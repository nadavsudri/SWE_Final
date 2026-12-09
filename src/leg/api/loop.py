"""Planning loop (Algorithm 1) runs for the UI, after preprocessing and advice.

GET  /api/loop/options                       settings with defaults, ranges and the paper's values
POST /api/loop                               {area_id, run_id, advice_key, budget, ...settings} -> {job_id}
GET  /api/loop/jobs/{job_id}                 status, round i of n, stage; the run so far (rounds as they finish)
GET  /api/loop/runs?area_id=&prep_run=       saved runs, newest first
GET  /api/loop/runs/{area_id}/{run_id}       one run: final sites with coordinates (map pins), every round in detail

One run at a time. Every round keeps the exact prompts sent and the answers, so the UI can show
step by step what the algorithm did.
"""
from __future__ import annotations

import csv
import json
import re
import threading
import time
from functools import lru_cache
from pathlib import Path

from leg import advice as adv
from leg import loop
from leg.names import clean

KEY = re.compile(r"^[A-Za-z0-9_-]{1,120}$")
DRY_RUN = "dry-run"
MODELS = [{"id": "claude-haiku-5-5", "label": "Claude Haiku 5.5", "usd_per_mtok": list(loop.PRICES["claude-haiku-5-5"])},
          {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5", "usd_per_mtok": list(loop.PRICES["claude-sonnet-5-5"])},
          {"id": DRY_RUN, "label": "Test run (rule-based stand-in, no model, free)", "usd_per_mtok": [0, 0]}]
STAGES = {"greedy": "Round 0: greedy placement", "planning": "The model is choosing the allocation",
          "placing": "GuidedGreedy is placing the facilities", "feedback": "The model is reviewing the round",
          "done": "Done"}


def options() -> dict:
    """What the UI shows. `paper` is the value the paper uses where it states one."""
    return {"settings": [
        {"key": "budget", "label": "New facilities (b)", "type": "int", "min": 1, "max": 1000, "default": 10, "paper": None,
         "help": "How many new facilities to place."},
        {"key": "rounds", "label": "Rounds", "type": "int", "min": 1, "max": 50, "default": 10, "paper": None,
         "help": "Planning rounds after the greedy start (round 0)."},
        {"key": "alpha", "label": "Alpha (α)", "type": "float", "min": 0, "max": 1, "step": 0.05, "default": 0.5, "paper": None,
         "help": "GuidedGreedy: the first ⌈αb⌉+1 picks are checked against β (Algorithm 2, line 8)."},
        {"key": "beta", "label": "Beta (β)", "type": "float", "min": 0, "max": 1, "step": 0.05, "default": 1.0, "paper": None,
         "help": "A checked pick follows the model's district only if it reaches at least β of the best site "
                 "anywhere. β = 1 means only equally good sites, so the result stays close to greedy."},
        {"key": "feedback", "label": "Feedback", "type": "choice", "choices": ["verbal", "numeric"], "default": "verbal",
         "paper": "verbal", "help": "verbal: a second model call reviews each round (the paper's method). "
                                    "numeric: the code reports coverage and advice scores."},
        {"key": "window", "label": "Window", "type": "int", "min": 1, "max": 50, "default": 1, "paper": 1,
         "help": "Earlier rounds compared in each review."},
        {"key": "max_moves", "label": "Moves per round", "type": "int", "min": 1, "max": 1000, "default": 2, "paper": 2,
         "help": "The model moves 1 to this many new facilities between districts each round."},
        {"key": "final", "label": "Final answer", "type": "choice", "choices": ["last", "best"], "default": "last",
         "paper": "last", "help": "last: the last round (the paper). best: the round with the best advice score, then coverage."},
        {"key": "model", "label": "Model", "type": "choice", "choices": [m["id"] for m in MODELS],
         "labels": {m["id"]: m["label"] for m in MODELS}, "default": loop.DEFAULT_LOOP_MODEL, "paper": None,
         "help": "Planner and reviewer. The paper used Gemini 2.5 Flash."},
    ], "stages": STAGES}


# ------------------------------------------------------------------ coordinates
@lru_cache(maxsize=8)
def _cells(prep_dir: str) -> dict[int, tuple]:
    """grid cell id -> (lat, lon, district, ADM1) from population.csv."""
    out = {}
    with open(Path(prep_dir) / "population.csv", newline="") as f:
        for r in csv.DictReader(f):
            c = int(float(r["cell"]))
            if c not in out:
                out[c] = (float(r["lat"]), float(r["lon"]), clean(r["ADM3"]), clean(r["ADM1"]))
    return out


@lru_cache(maxsize=4)
def _cell_ids(prep_dir: str, max_minutes: float) -> tuple:
    """Instance index -> grid cell id, for runs saved before cell ids were recorded."""
    from leg.algo.instance import Instance
    return tuple(Instance.load(prep_dir, max_minutes=max_minutes).meta["cell_ids"])


def _geo(prep_dir: str, r: dict, max_minutes: float) -> list[dict]:
    cells = r.get("cells") or [_cell_ids(prep_dir, max_minutes)[i] for i in r["sites"]]
    table = _cells(prep_dir)
    out = []
    for c in cells:
        lat, lon, d, a1 = table.get(int(c), (None, None, None, None))
        out.append({"cell": int(c), "lat": lat, "lon": lon, "district": d, "adm1": a1})
    return out


def _existing(prep_dir: str) -> list[dict]:
    p = Path(prep_dir) / "existing.csv"
    if not p.exists():
        return []
    with open(p, newline="") as f:
        return [{"lat": float(r["lat"]), "lon": float(r["lon"]), "name": r.get("name") or None,
                 "type": r.get("type") or None} for r in csv.DictReader(f)]


# ------------------------------------------------------------------ views
def _moved(prev: dict, cur: dict) -> dict:
    out = [{"district": k, "n": prev[k] - cur.get(k, 0)} for k in prev if prev[k] > cur.get(k, 0)]
    inn = [{"district": k, "n": cur[k] - prev.get(k, 0)} for k in cur if cur[k] > prev.get(k, 0)]
    return {"from": out, "to": inn}


def run_view(run_dir: Path, running: bool = False) -> dict:
    run = loop.load_run(run_dir)
    cfg, rs, res = run["config"], run["rounds"], run["result"]
    prep = cfg["prep_run"]
    mm = float(cfg.get("max_minutes", 120))
    g = rs[0] if rs else None
    rounds = []
    for i, r in enumerate(rs):
        prev = rs[i - 1] if i else None
        rounds.append({
            "round": r["round"], "source": r.get("source", "model"),
            "asked": r["allocation"], "placed": r["placed"],
            "moved": _moved(prev["placed"], r["placed"]) if prev else None,
            "moves": r.get("moves"),
            "placed_differently": r.get("placed_differently") or {},
            "coverage": r["coverage"], "coverage_pct": r["coverage_pct"],
            "coverage_change": r["coverage"] - prev["coverage"] if prev else None,
            "vs_greedy_pct": 100 * (r["coverage"] / g["coverage"] - 1) if g and g["coverage"] else 0.0,
            "alignment": r["alignment"], "scores": r["scores"],
            "per_district": r["per_district"],
            "attempts": r.get("attempts", []), "repairs": r.get("repairs", []),
            "feedback": r.get("feedback"), "feedback_note": r.get("feedback_note"),
            "prompts": r.get("prompts", {}), "tokens": r.get("tokens"), "seconds": r.get("seconds"),
            "sites": _geo(prep, r, mm)})
    final = None
    if res:
        fr = next(x for x in rounds if x["round"] == res["final_round"])
        final = {"round": res["final_round"], "rule": res["final"], "sites": fr["sites"], "allocation": res["allocation"],
                 "placed": fr["placed"], "coverage": res["coverage"], "coverage_pct": res["coverage_pct"],
                 "vs_greedy_pct": fr["vs_greedy_pct"], "alignment": res["alignment"], "scores": res["scores"],
                 "per_district": fr["per_district"]}
    return {"area_id": Path(run_dir).parent.name, "run_id": Path(run_dir).name,
            "status": "running" if running else ("done" if res else "incomplete"),
            "config": {k: cfg.get(k) for k in ("prep_run", "advice_set", "advice", "scored", "districts", "budget",
                                               "rounds", "feedback", "window", "max_moves", "alpha", "beta", "final",
                                               "model", "started_at")},
            "greedy": {"coverage": g["coverage"], "coverage_pct": g["coverage_pct"], "alignment": g["alignment"],
                       "scores": g["scores"], "sites": rounds[0]["sites"]} if g else None,
            "final": final, "rounds": rounds, "existing": _existing(prep),
            "summary": {k: res[k] for k in ("rounds_run", "stopped_early", "best_round", "repaired_rounds",
                                            "retried_rounds", "rounds_placed_differently", "llm_calls", "tokens",
                                            "cost_usd_estimate", "finished_at")} if res else None}


def run_summary(run_dir: Path) -> dict:
    cfg = json.loads((run_dir / "config.json").read_text(encoding="utf-8"))
    res_p = run_dir / "result.json"
    res = json.loads(res_p.read_text(encoding="utf-8")) if res_p.exists() else None
    g = None
    if res:
        g = res["greedy"]["coverage"]
    return {"area_id": run_dir.parent.name, "run_id": run_dir.name, "prep_run": Path(cfg["prep_run"]).name,
            "advice_set": Path(cfg["advice_set"]).name if cfg.get("advice_set") else None,
            "budget": cfg["budget"], "rounds": cfg["rounds"], "alpha": cfg["alpha"], "beta": cfg["beta"],
            "feedback": cfg["feedback"], "model": cfg["model"], "status": "done" if res else "incomplete",
            "final_round": res["final_round"] if res else None,
            "coverage_pct": res["coverage_pct"] if res else None,
            "vs_greedy_pct": 100 * (res["coverage"] / g - 1) if res and g else None,
            "alignment": res["alignment"] if res else None,
            "cost_usd_estimate": res["cost_usd_estimate"] if res else None}


# ------------------------------------------------------------------ jobs
class LoopJob:
    def __init__(self, prep_dir: Path, advice_dir: Path, cfg: loop.LoopConfig):
        self.id = __import__("uuid").uuid4().hex[:12]
        self.prep_dir, self.advice_dir, self.cfg = prep_dir, advice_dir, cfg
        self.status, self.round, self.stage = "queued", 0, None
        self.error: str | None = None
        self.run_dir: Path | None = None
        self.started = self.ended = None
        self.lock = threading.Lock()
        self.thread: threading.Thread | None = None

    @property
    def running(self) -> bool:
        return self.thread is not None and self.thread.is_alive()

    def progress(self, i: int, n: int, stage: str) -> None:
        with self.lock:
            self.round, self.stage = i, stage

    def view(self) -> dict:
        with self.lock:
            v = {"job_id": self.id, "status": self.status, "running": self.running, "round": self.round,
                 "rounds": self.cfg.rounds, "stage": self.stage, "stage_label": STAGES.get(self.stage, ""),
                 "elapsed_s": round((self.ended or time.time()) - self.started, 1) if self.started else 0.0,
                 "error": self.error, "area_id": self.run_dir.parent.name if self.run_dir else None,
                 "run_id": self.run_dir.name if self.run_dir else None, "run": None}
            run_dir, status = self.run_dir, self.status
        if run_dir is not None and (run_dir / "config.json").exists():
            try:
                v["run"] = run_view(run_dir, running=status == "running")
            except (ValueError, KeyError, StopIteration, json.JSONDecodeError):
                pass  # a line being written; the next poll has it
        return v


class LoopManager:
    def __init__(self, runs_root: Path, processed: Path, advice_root: Path, env_file: Path = Path(".env"),
                 llm_factory=None):
        self.root, self.processed, self.advice_root = Path(runs_root), Path(processed), Path(advice_root)
        self.env_file = env_file
        self.llm_factory = llm_factory
        self.jobs: dict[str, LoopJob] = {}

    def busy(self) -> LoopJob | None:
        return next((j for j in self.jobs.values() if j.running), None)

    def _llm(self, model: str):
        if model == DRY_RUN:
            from leg.loop.__main__ import dry_run_llm
            return dry_run_llm()
        if self.llm_factory is not None:
            return self.llm_factory(model)
        return loop.claude_loop_llm(model, self.env_file)

    def create(self, area_id: str, run_id: str, advice_key: str, settings: dict) -> LoopJob:
        """Validate; raises FileNotFoundError / ValueError / RuntimeError (no API key)."""
        if not (KEY.match(area_id) and KEY.match(run_id)):
            raise FileNotFoundError("Unknown preprocessing run.")
        prep = self.processed / area_id / run_id
        if not (prep / "population.csv").exists():
            raise FileNotFoundError("Unknown preprocessing run: preprocess the area first.")
        ad = self.advice_root / advice_key
        if not KEY.match(advice_key) or advice_key == "uploads" or not (ad / adv.SCORING).exists():
            raise FileNotFoundError("Unknown advice set: upload the advice file first.")
        allowed = {s["key"] for s in options()["settings"]}
        unknown = set(settings) - allowed
        if unknown:
            raise ValueError(f"Unknown settings: {sorted(unknown)}")
        kw = {k: v for k, v in settings.items() if v is not None}
        if "budget" not in kw:
            raise ValueError("Set the number of new facilities (budget).")
        cfg = loop.LoopConfig(**kw)
        cfg.check()
        self._llm(cfg.model)                    # RuntimeError now if there is no API key
        return LoopJob(prep, ad, cfg)

    def start(self, job: LoopJob) -> LoopJob:
        self.jobs[job.id] = job
        job.thread = threading.Thread(target=self._run, args=(job,), daemon=True)
        job.thread.start()
        return job

    def _run(self, job: LoopJob) -> None:
        with job.lock:
            job.status, job.started = "running", time.time()

        def started(d: Path) -> None:
            with job.lock:
                job.run_dir = d
        try:
            loop.run_loop(job.prep_dir, adv.load_dir(job.advice_dir), job.cfg, self._llm(job.cfg.model), self.root,
                          progress=job.progress, on_start=started)
            with job.lock:
                job.status = "done"
        except Exception as e:  # noqa: BLE001 - shown to the user
            with job.lock:
                job.status, job.error = "failed", f"{type(e).__name__}: {e}"
        finally:
            with job.lock:
                job.ended = time.time()

    def run_dir(self, area_id: str, run_id: str) -> Path:
        d = self.root / area_id / run_id
        if not (KEY.match(area_id) and KEY.match(run_id)) or not (d / "config.json").exists():
            raise FileNotFoundError("Unknown planning run.")
        return d

    def runs(self, area_id: str | None = None, prep_run: str | None = None) -> list[dict]:
        if area_id is not None and not KEY.match(area_id):
            return []
        areas = [self.root / area_id] if area_id else (sorted(self.root.iterdir()) if self.root.is_dir() else [])
        out = []
        for a in areas:
            if not a.is_dir():
                continue
            for d in a.iterdir():
                if (d / "config.json").exists():
                    s = run_summary(d)
                    if prep_run is None or s["prep_run"] == prep_run:
                        out.append(s)
        return sorted(out, key=lambda s: s["run_id"], reverse=True)
