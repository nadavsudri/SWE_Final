"""Repeatable experiments: the paper's method (LEG) against four baselines on the same input.

  greedy        largest gain first; LEG's own starting point
  ilp           exact optimum of coverage
  proportional  no LLM: facilities per district in proportion to the people not yet within reach,
                placed by the same GuidedGreedy. Shows what the LLM itself adds.
  random        seeded random sites

An experiment is a folder with experiment.json (all settings), advice.txt, scoring.json (the advice
scoring functions, written once and frozen) and raw/ (the pinned input snapshots).

Every run is saved at once as its own file in results/<name>/logs/, failures included, so a stopped
experiment continues where it stopped. The CSV tables are rebuilt from those files.
"""
from __future__ import annotations

import csv
import hashlib
import json
import platform
import statistics
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path

import requests

from leg import advice as adv
from leg import loop
from leg.advice.plan import PlanBuilder
from leg.algo import check, coverage, greedy, guided_greedy, ilp, random_sites
from leg.loop.__main__ import dry_run_llm
from leg.prep import PrepParams
from leg.prep.run import prepare

METHODS = ["leg", "greedy", "ilp", "proportional", "random"]
MAX_ATTEMPTS = 3          # a failed LEG run is recorded, then replaced, at most this many tries per start
RUN_COLS = ["method", "b", "alpha", "beta", "run", "seed", "attempt", "status", "valid", "covered_people",
            "covered_pct", "pct_of_optimum", "advice", "seconds", "llm_seconds", "best_round", "best_covered_pct",
            "best_advice", "retried_rounds", "repaired_rounds", "llm_calls", "tokens_in", "tokens_out", "cost_usd",
            "started_at", "log", "error"]
SUMMARY_COLS = ["method", "b", "alpha", "ok", "failed", "invalid", "covered_pct_mean", "covered_pct_sd",
                "advice_mean", "advice_sd", "seconds_mean", "seconds_sd", "llm_seconds_mean",
                "best_covered_pct_mean", "best_advice_mean", "cost_usd_total"]


class Stop(RuntimeError):
    """Nothing further can work (bad key, bad request): stop instead of recording 30 failures."""


# ------------------------------------------------------------------ inputs
def load_experiment(folder: Path | str) -> dict:
    d = Path(folder)
    exp = json.loads((d / "experiment.json").read_text(encoding="utf-8"))
    exp["folder"] = d
    for a in exp["configs"]:
        loop.LoopConfig(budget=a["b"], alpha=a["alpha"], **exp["leg"]).check()
    return exp


def prepared_input(exp: dict, out: Path | str = "data/processed") -> Path:
    """Preprocess the pinned snapshots, or reuse a run made from exactly them with the same settings."""
    params = PrepParams()
    want = json.loads(json.dumps(params.__dict__))
    for m in sorted(Path(out).glob(f"{exp['area_id']}/*/meta.json"), reverse=True):
        meta = json.loads(m.read_text(encoding="utf-8"))
        if meta["params"] == want and {k: meta["inputs"].get(k) for k in exp["inputs"]} == exp["inputs"]:
            return m.parent
    pinned = {k.replace("worldpop_2026", "worldpop"): v for k, v in exp["inputs"].items() if not k.startswith("parent_")}
    return prepare(exp["area_id"], exp["folder"] / exp.get("raw", "raw"), out, pinned, params, fetch_parents=False)


def frozen_scoring(exp: dict, builder: PlanBuilder) -> dict:
    """The saved scoring functions, checked again on this area. Never rewritten here."""
    rec = adv.load_dir(exp["folder"])
    texts = adv.read_advice(exp["folder"] / "advice.txt")
    if [i["advice"] for i in rec["items"]] != texts:
        raise ValueError("scoring.json was written for other advice than advice.txt")
    plans = adv.sample_plans(builder, min(a["b"] for a in exp["configs"]))
    for n, it in enumerate(rec["items"], 1):
        if str(n) in exp.get("not_scored", {}):
            it["measurable"] = False                 # the planner still reads it
        it["check"] = adv.check_function(it["code"], plans) if it["measurable"] else None
        if it["measurable"] and not it["check"]["passed"]:
            raise ValueError(f"advice {n} failed its checks: {it['check']['errors']}")
    return rec


def proportional(builder: PlanBuilder, b: int) -> dict[str, int]:
    """Largest-remainder split of b by people not yet within reach."""
    need = {d["name"]: d["population"] - d["covered_before"] for d in builder.plan([], b)["districts"]}
    total = sum(need.values())
    share = {k: b * v / total for k, v in need.items()}
    out = {k: int(v) for k, v in share.items()}
    for k in sorted(share, key=lambda k: (out[k] - share[k], k))[:b - sum(out.values())]:
        out[k] += 1
    return out


# ------------------------------------------------------------------ the model, with waiting for busy servers
class Timed:
    """Adds up time spent in calls; waits and asks again when the server is busy or unreachable."""

    def __init__(self, llm, waits=(2, 5, 15, 30, 60), sleep=time.sleep):
        self.llm, self.waits, self.sleep = llm, waits, sleep
        self.seconds = self.waited = 0.0

    def __call__(self, prompt: str):
        for wait in (*self.waits, None):
            t = time.perf_counter()
            try:
                return self.llm(prompt)
            except requests.HTTPError as e:
                code = e.response.status_code if e.response is not None else 0
                if code in (400, 401, 403, 404):
                    raise Stop(f"Claude answered {code}: check the API key and the model name") from e
                if wait is None:
                    raise
            except (requests.ConnectionError, requests.Timeout):
                if wait is None:
                    raise
            finally:
                self.seconds += time.perf_counter() - t
            self.waited += wait
            self.sleep(wait)


# ------------------------------------------------------------------ running
def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def settings_hash(exp: dict, scoring: dict) -> str:
    """What must not change between runs of one experiment (configs and run count may grow)."""
    fixed = {k: exp[k] for k in ("area_id", "inputs", "leg")} | {"not_scored": sorted(exp.get("not_scored", {}))}
    fixed["max_reply_tokens"] = loop.MAX_REPLY_TOKENS
    fixed["scoring"] = [[i["advice"], i["measurable"], i["code"]] for i in scoring["items"]]
    return hashlib.sha256(json.dumps(fixed, sort_keys=True).encode()).hexdigest()


def environment() -> dict:
    def git(*a):
        try:
            return subprocess.run(["git", *a], capture_output=True, text=True, timeout=10).stdout.strip()
        except OSError:
            return ""
    return {"git_commit": git("rev-parse", "HEAD"), "uncommitted_code": bool(git("status", "--porcelain", "--", "src")),
            "python": platform.python_version(), "system": platform.platform(),
            "packages": {p: version(p) for p in ("numpy", "scipy", "highspy", "rasterio", "shapely", "scikit-image")}}


def name_of(method: str, b: int, alpha, run: int, attempt: int = 1) -> str:
    a = f"_a{alpha:g}" if alpha is not None else ""
    return f"{method}_b{b}{a}_run{run:02d}" + (f"_try{attempt}" if attempt > 1 else "")


class Runner:
    def __init__(self, exp: dict, out_root: Path | str = "results", processed: Path | str = "data/processed",
                 dry_run: bool = False, llm_factory=None, say=print):
        self.exp, self.say, self.dry = exp, say, dry_run
        self.out = Path(out_root) / (exp["name"] + ("-dry-run" if dry_run else ""))
        self.logs = self.out / "logs"
        self.prep = prepared_input(exp, processed)
        self.builder = PlanBuilder.from_run(self.prep)
        self.scoring = frozen_scoring(exp, self.builder)
        self.leg = dict(exp["leg"]) | ({"model": "dry-run"} if dry_run else {})
        self.factory = (lambda: dry_run_llm()) if dry_run else llm_factory or (lambda: loop.claude_loop_llm(self.leg["model"]))
        self.total = float(self.builder.inst.weight.sum())
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.optimum: dict[int, float] = {}
        self._manifest()

    def _manifest(self) -> None:
        self.logs.mkdir(parents=True, exist_ok=True)
        p, h = self.out / "experiment.json", settings_hash(self.exp, self.scoring)
        old = json.loads(p.read_text(encoding="utf-8")) if p.exists() else None
        if old and old["settings_hash"] != h:
            raise ValueError(f"{self.out} holds results made with other settings: use another name in experiment.json")
        meta = json.loads((self.prep / "meta.json").read_text(encoding="utf-8"))
        sessions = (old["sessions"] if old else []) + [{"started_at": now(), **environment()}]
        p.write_text(json.dumps({k: v for k, v in self.exp.items() if k != "folder"} | {
            "settings_hash": h, "max_reply_tokens": loop.MAX_REPLY_TOKENS, "dry_run": self.dry, "input_totals": meta["totals"],
            "people_not_covered_today": round(self.total),
            "scored_advice": [n for n, i in enumerate(self.scoring["items"], 1) if adv.used(i)],
            "sessions": sessions}, indent=2, ensure_ascii=False), encoding="utf-8")
        (self.out / "advice_texts.json").write_text(json.dumps([i["advice"] for i in self.scoring["items"]],
                                                               indent=1, ensure_ascii=False), encoding="utf-8")

    # ---- one row
    def row(self, method, b, alpha, run, sites, seconds, **extra) -> dict:
        inst = self.builder.inst
        value = coverage(inst, sites)
        guided = method in ("leg", "proportional")
        opt = self.optimum.get(b)
        rep = check(inst, sites, b, alpha if guided else None, self.leg["beta"] if guided else None, opt)
        al = adv.alignment(self.scoring, self.builder.plan(sites, b))
        ids = inst.meta["cell_ids"]
        r = {"method": method, "b": b, "alpha": alpha, "beta": self.leg["beta"] if guided else None, "run": run,
             "attempt": 1, "status": "ok", "valid": rep.ok, "error": "; ".join(rep.errors),
             "covered_people": round(value), "covered_pct": 100 * value / self.total,
             "pct_of_optimum": 100 * value / opt if opt else None, "advice": al["alignment"],
             "scores": al["scores"], "seconds": seconds, "cells": [int(ids[int(c)]) for c in sites]}
        return r | extra

    def save(self, r: dict) -> None:
        with self.lock:
            p = self.logs / (name_of(r["method"], r["b"], r["alpha"], r["run"], r["attempt"]) + ".json")
            p.write_text(json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
            tables(self.out)
        res = (f"covers {r['covered_pct']:.1f}%, advice {r['advice']:.3f}, {r['seconds']:.1f} s"
               + ("" if r["valid"] else f"  INVALID: {r['error']}")) if r["status"] == "ok" else f"FAILED: {r['error']}"
        self.say(f"  {p.stem:28s} {res}")

    def done(self, method, b, alpha, run) -> bool:
        return any(json.loads(p.read_text(encoding="utf-8"))["status"] == "ok"
                   for p in self._files(method, b, alpha, run))

    def _files(self, method, b, alpha, run) -> list[Path]:
        stem = name_of(method, b, alpha, run)
        return [p for p in self.logs.glob(f"{stem}*.json") if p.stem == stem or p.stem.startswith(stem + "_try")]

    # ---- baselines: seconds, no cost
    def baselines(self) -> None:
        inst = self.builder.inst
        for b in sorted({a["b"] for a in self.exp["configs"]}):
            t = time.perf_counter()
            g = greedy(inst, b)
            g_s = time.perf_counter() - t
            p = self._files("ilp", b, None, 1)
            if p:
                self.optimum[b] = json.loads(p[0].read_text(encoding="utf-8"))["optimum"]
            else:
                best = ilp(inst, b, self.exp["ilp_time_limit_s"], warm_start=g.sites)
                self.optimum[b] = best.value if best.optimal else None
                self.save(self.row("ilp", b, None, 1, best.sites, best.seconds, optimum=self.optimum[b],
                                   proven_optimal=best.optimal, upper_bound=best.upper_bound))
            if not self.done("greedy", b, None, 1):
                self.save(self.row("greedy", b, None, 1, g.sites, g_s))
            for run, seed in enumerate(self.exp["random_seeds"], 1):
                if not self.done("random", b, None, run):
                    t = time.perf_counter()
                    s = random_sites(inst, b, seed)
                    self.save(self.row("random", b, None, run, s, time.perf_counter() - t, seed=seed))
        for a in self.exp["configs"]:
            if not self.done("proportional", a["b"], a["alpha"], 1):
                t = time.perf_counter()
                alloc = proportional(self.builder, a["b"])
                s = guided_greedy(inst, a["b"], self.builder.allocation_ids(alloc), a["alpha"], self.leg["beta"]).sites
                self.save(self.row("proportional", a["b"], a["alpha"], 1, s, time.perf_counter() - t, allocation=alloc))

    # ---- LEG
    def leg_run(self, b: int, alpha: float, run: int) -> None:
        for _ in range(MAX_ATTEMPTS):
            if self.stop.is_set():
                return
            attempt = len(self._files("leg", b, alpha, run)) + 1
            stem = name_of("leg", b, alpha, run, attempt)
            started, llm, where = now(), None, []
            try:
                llm = Timed(self.factory())
                d = loop.run_loop(self.prep, self.scoring, loop.LoopConfig(budget=b, alpha=alpha, **self.leg), llm,
                                  self.logs / stem, on_start=where.append,
                                  progress=lambda *_: self._check_stop())
                r = self._leg_row(d, b, alpha, run, llm)
            except Stop as e:
                self.stop.set()
                self.error = self.error or str(e)        # the first reason, not the other workers' "stopped"
                return
            except Exception as e:  # noqa: BLE001 - recorded as a failed run, never hidden
                r = {"method": "leg", "b": b, "alpha": alpha, "beta": self.leg["beta"], "run": run, "status": "failed",
                     "valid": None, "error": f"{type(e).__name__}: {e}"[:300],
                     "seconds": None, "llm_seconds": llm.seconds if llm else None}
            r |= {"attempt": attempt, "started_at": started,
                  "log": str(where[0].relative_to(self.out)) if where else None}
            self.save(r)
            if r["status"] == "ok":
                return

    def _check_stop(self) -> None:
        if self.stop.is_set():
            raise Stop("stopped")

    def _leg_row(self, d: Path, b, alpha, run, llm: Timed) -> dict:
        data = loop.load_run(d)
        rounds, res = data["rounds"], data["result"]
        problems = []
        for x in rounds:                               # every round, not only the final plan
            guided = x["round"] > 0
            rep = check(self.builder.inst, x["sites"], b, alpha if guided else None,
                        self.leg["beta"] if guided else None, self.optimum.get(b))
            if abs(rep.value - x["coverage"]) > 1e-3:
                rep.errors.append("saved coverage differs from the recount")
            problems += [f"round {x['round']}: {e}" for e in rep.errors]
        best = next(x for x in rounds if x["round"] == res["best_round"])
        # planning time only, like the baselines: reading the input and waiting for a busy server are left out
        seconds = sum(x["seconds"] for x in rounds) - llm.waited
        r = self.row("leg", b, alpha, run, res["sites"], seconds, llm_seconds=llm.seconds,
                     waited_for_server=llm.waited, best_round=res["best_round"],
                     best_covered_pct=best["coverage_pct"], best_advice=best["alignment"],
                     retried_rounds=len(res["retried_rounds"]), repaired_rounds=len(res["repaired_rounds"]),
                     llm_calls=res["llm_calls"], tokens_in=res["tokens"]["input"], tokens_out=res["tokens"]["output"],
                     cost_usd=res["cost_usd_estimate"],
                     rounds=[{"round": x["round"], "covered_pct": x["coverage_pct"], "advice": x["alignment"],
                              "moves": x.get("moves", 0)} for x in rounds])
        if problems:
            r |= {"valid": False, "error": "; ".join(problems)[:500]}
        return r

    def run(self, runs: int | None = None, workers: int = 4) -> bool:
        """Baselines, then LEG runs 1..runs of every config. Finished runs are skipped. True = all there."""
        self.say(f"{self.exp['name']}: {self.builder.inst.n_cells:,} cells, {len(self.builder.keys)} districts, "
                 f"{self.total:,.0f} people not covered today. Results in {self.out}")
        self.baselines()
        n = runs or self.exp["runs"]
        todo = [(a["b"], a["alpha"], i) for i in range(1, n + 1) for a in self.exp["configs"]]
        left = [x for x in todo if not self.done("leg", *x)]
        self.say(f"LEG: {len(left)} of {len(todo)} runs to do, {workers} at a time")
        self.error = None
        if left:
            self.factory()                               # no API key: say so now, before any run
        pool = ThreadPoolExecutor(workers)
        try:
            for f in [pool.submit(self.leg_run, *x) for x in left]:
                f.result()
        except KeyboardInterrupt:
            self.stop.set()
            self.error = "stopped by the user; start again to continue"
        pool.shutdown(wait=True, cancel_futures=True)
        if self.error:
            self.say(f"STOPPED: {self.error}")
        missing = [x for x in todo if not self.done("leg", *x)]
        if missing:
            self.say(f"{len(missing)} runs are still missing: run the same command again")
        return not missing


# ------------------------------------------------------------------ tables
def rows_of(out: Path | str) -> list[dict]:
    rows = [json.loads(p.read_text(encoding="utf-8")) for p in Path(out).glob("logs/*.json")]
    return sorted(rows, key=lambda r: (METHODS.index(r["method"]), r["b"], r["alpha"] or 0, r["run"], r["attempt"]))


def _write(path: Path, cols: list[str], rows: list[dict]) -> None:
    def cell(v):
        return "" if v is None else round(v, 4) if isinstance(v, float) else v
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(cols)
        w.writerows([cell(r.get(c)) for c in cols] for r in rows)


def summarize(rows: list[dict]) -> list[dict]:
    """Mean and sample standard deviation over successful, valid runs; failures are counted beside them."""
    out = []
    for key in dict.fromkeys((r["method"], r["b"], r["alpha"]) for r in rows):
        g = [r for r in rows if (r["method"], r["b"], r["alpha"]) == key]
        ok = [r for r in g if r["status"] == "ok"]
        good = [r for r in ok if r["valid"]]
        s = dict(zip(("method", "b", "alpha"), key)) | {"ok": len(good), "failed": len(g) - len(ok), "invalid": len(ok) - len(good)}
        for c in ("covered_pct", "advice", "seconds", "llm_seconds", "best_covered_pct", "best_advice"):
            v = [r[c] for r in good if r.get(c) is not None]
            s[c + "_mean"] = statistics.fmean(v) if v else None
            s[c + "_sd"] = statistics.stdev(v) if len(v) > 1 else None
        cost = [r["cost_usd"] for r in ok if r.get("cost_usd") is not None]
        s["cost_usd_total"] = sum(cost) if cost else None
        out.append(s)
    return out


def tables(out: Path | str) -> None:
    out, rows = Path(out), rows_of(out)
    _write(out / "runs.csv", RUN_COLS, rows)
    _write(out / "summary.csv", SUMMARY_COLS, summarize(rows))
    key = ("method", "b", "alpha", "run")
    ok = [r for r in rows if r["status"] == "ok"]
    _write(out / "rounds.csv", [*key, "round", "covered_pct", "advice", "moves"],
           [{k: r[k] for k in key} | x for r in ok for x in r.get("rounds", [])])
    _write(out / "advice.csv", [*key, "advice_no", "score"],
           [{k: r[k] for k in key} | {"advice_no": n, "score": s} for r in ok
            for n, s in enumerate(r["scores"], 1) if s is not None])
