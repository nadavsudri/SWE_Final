"""Algorithm 1: the LLM planning loop (Trabelsi et al.), with GuidedGreedy placing every allocation.

Round 0: plain greedy -> S0 and its per-district counts h(S0) (the starting allocation).
Round i = 1..rounds:
  1. the planner LLM gets Prompt_i = P_Fix || P_Editable and returns an allocation {district: n}
  2. validate (every district, whole numbers, sum = budget, at most max_moves changes); on errors ask
     again (retries), then repair deterministically and log it (the paper has no fallback)
  3. GuidedGreedy(alpha, beta) places it -> S_i
     With greedy_minimum (the paper's Remark 2, only for beta = 1) GuidedGreedy is skipped: the districts of
     greedy's first ceil(alpha*b) sites are a minimum for the planner, and its allocation is placed as asked
  4. measure: people newly within reach f(S_i), and the score on every advice (always computed for
     the results; shown to the planner only with numeric feedback)
  5. feedback over the last `window` rounds: verbal = a second LLM call (the paper's main version),
     numeric = written by code from the scores (our definition of the paper's numeric variant)
  6. append the feedback to P_Editable
Optional early stop after `patience` rounds without a better (alignment, coverage).
Final answer: the last round (paper) or the best one by (alignment, coverage).

Each run is saved in data/runs/<area>/<time>/: config.json, rounds.jsonl, result.json.
"""
from __future__ import annotations

import json
import math
import re
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import numpy as np

from leg import advice as adv
from leg.advice.plan import PlanBuilder
from leg.algo.greedy import greedy, guided_greedy
from leg.llm.claude import LLMReplyError
from leg.loop.allocation import moves, repair, validate
from leg.loop.prompts import numeric_feedback, planner_prompt, reflection_prompt

LLM = Callable[[str], tuple[dict, dict]]

# USD per million tokens (input, output); for the cost estimate only. Check current prices.
PRICES = {"dry-run": (0.0, 0.0), "fake": (0.0, 0.0), "claude-haiku-5-5": (0.10, 0.50), "claude-sonnet-5-5": (2.0, 10.0), "claude-opus-5-5": (4.0, 20.0)}
DEFAULT_LOOP_MODEL = "claude-haiku-5-5"
# The model thinks before it answers and that counts too: at 3000 some replies ended before any text.
# Only tokens actually written are paid for.
MAX_REPLY_TOKENS = 12000


@dataclass
class LoopConfig:
    budget: int
    rounds: int = 10
    feedback: str = "verbal"          # verbal | numeric
    window: int = 1                   # earlier rounds compared in the feedback (paper default: 1)
    max_moves: int | None = 2         # paper: "move either one or two units"; None = any number (>= 1)
    alpha: float = 0.5
    beta: float = 1.0
    greedy_minimum: bool = False      # Remark 2 of the paper (beta = 1): greedy's sites as a minimum, no override
    final: str = "last"               # last (paper) | best
    patience: int = 0                 # stop after this many rounds without improvement; 0 = never
    retries: int = 2                  # times to ask again for an invalid allocation before repairing
    model: str = DEFAULT_LOOP_MODEL
    max_minutes: float = 120.0
    extra: dict = field(default_factory=dict)

    def check(self) -> None:
        if self.budget < 1:
            raise ValueError("budget must be at least 1")
        if not 1 <= self.rounds <= 50:
            raise ValueError("rounds must be between 1 and 50")
        if self.feedback not in ("verbal", "numeric"):
            raise ValueError("feedback must be verbal or numeric")
        if not 1 <= self.window <= max(self.rounds, 1):
            raise ValueError("window must be between 1 and the number of rounds")
        if self.max_moves is not None and self.max_moves < 1:
            raise ValueError("max_moves must be at least 1 (or None for no limit)")
        if not (0 <= self.alpha <= 1 and 0 <= self.beta <= 1):
            raise ValueError("alpha and beta must be in [0, 1]")
        if self.greedy_minimum and self.beta != 1:
            raise ValueError("greedy_minimum is defined for beta = 1 only")
        if self.final not in ("last", "best"):
            raise ValueError("final must be last or best")
        if self.patience < 0 or self.retries < 0:
            raise ValueError("patience and retries must be >= 0")


def cost_usd(usage: list[dict]) -> float | None:
    tot = 0.0
    for u in usage:
        p = PRICES.get(u.get("model", "")) or next((v for k, v in PRICES.items() if u.get("model", "").startswith(k)), None)
        if p is None:
            return None
        tot += u.get("input_tokens", 0) * p[0] / 1e6 + u.get("output_tokens", 0) * p[1] / 1e6
    return round(tot, 5)


def _key(r: dict) -> tuple:
    return (r["alignment"] if r["alignment"] is not None else -1.0, r["coverage"])


def claude_loop_llm(model: str = DEFAULT_LOOP_MODEL, env_file: Path | str = ".env",
                    max_tokens: int = MAX_REPLY_TOKENS) -> LLM:
    """The planner/reviewer model as an LLM callable. RuntimeError at once if there is no API key."""
    from leg.llm.claude import complete, load_api_key
    key = load_api_key(env_file)
    if not key:
        raise RuntimeError("The planning loop needs the Claude API key: set ANTHROPIC_API_KEY in .env")
    return lambda prompt: complete(prompt, key, model, max_tokens)


def run_loop(prep_dir: Path | str, advice_rec: dict, cfg: LoopConfig, llm: LLM,
             out_root: Path | str = "data/runs", progress=None, on_start=None) -> Path:
    """Run Algorithm 1 and save it. progress(round, rounds, stage) is called as it goes;
    on_start(run_dir) once the run folder exists (so a UI can read rounds.jsonl while it runs).
    Every round record keeps the exact prompts sent, so the run can be inspected step by step."""
    cfg.check()
    report = progress or (lambda *a: None)
    builder = PlanBuilder.from_run(prep_dir, cfg.max_minutes)
    inst = builder.inst
    advice = [it["advice"] for it in advice_rec["items"]]
    keys = [k for k in builder.keys if builder.key_to_id[k] is not None]   # districts with people
    if not keys:
        raise ValueError("no district with populated cells in this run")
    total_w = float(inst.weight.sum())
    cell_ids = inst.meta.get("cell_ids") if hasattr(inst, "meta") else None   # instance index -> grid cell id
    plan_empty = builder.plan([], cfg.budget)
    need = {d["name"]: d["population"] - d["covered_before"] for d in plan_empty["districts"]}

    run_id = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H%M%SZ")
    area_id = Path(prep_dir).parent.name
    out = Path(out_root) / area_id / run_id
    out.mkdir(parents=True)
    config = {"run_id": run_id, "prep_run": str(prep_dir), "advice_set": advice_rec.get("advice_file"),
              "advice_sha256": advice_rec.get("advice_sha256"), "advice": advice,
              "scored": [adv.used(it) for it in advice_rec["items"]], "districts": keys,
              "started_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), **asdict(cfg)}
    (out / "config.json").write_text(json.dumps(config, indent=2, ensure_ascii=False), encoding="utf-8")
    log = open(out / "rounds.jsonl", "w", encoding="utf-8")
    usage: list[dict] = []
    if on_start:
        on_start(out)

    def measure(rnd: int, sites, allocation: dict, extra: dict) -> dict:
        plan = builder.plan(sites, cfg.budget)
        al = adv.alignment(advice_rec, plan)
        f = float(inst.weight[_covered_cells(inst, sites)].sum())
        placed = {k: 0 for k in keys}
        for c in sites:
            placed[builder.id_to_key[int(inst.district[int(c)])]] += 1
        return {"round": rnd, "allocation": allocation, "placed": placed, "sites": [int(c) for c in sites],
                "cells": [int(cell_ids[int(c)]) for c in sites] if cell_ids else None, "coverage": f,
                "coverage_pct": 100 * f / total_w if total_w else 0.0, "scores": al["scores"],
                "alignment": al["alignment"], "per_district": {d["name"]: {"new": d["new_facilities"],
                "coverage_after_pct": d["coverage_after_pct"]} for d in plan["districts"]}, **extra}

    def write(r: dict) -> None:
        log.write(json.dumps(r, ensure_ascii=False) + "\n")
        log.flush()

    try:
        # ---- round 0: greedy (paper, line 3)
        report(0, cfg.rounds, "greedy")
        t = time.perf_counter()
        g = greedy(inst, cfg.budget)
        alloc0 = {k: 0 for k in keys}
        for c in g.sites:
            alloc0[builder.id_to_key[int(inst.district[int(c)])]] += 1
        minimum = None
        if cfg.greedy_minimum:          # greedy's first picks are also greedy's answer for the smaller budget
            minimum = {k: 0 for k in keys}
            for c in g.sites[:math.ceil(cfg.alpha * cfg.budget - 1e-12)]:
                minimum[builder.id_to_key[int(inst.district[int(c)])]] += 1
        r0 = measure(0, g.sites, alloc0, {"source": "greedy", "seconds": round(time.perf_counter() - t, 2)})
        write(r0)
        history = [r0]
        feedback: list[str] = []
        best, stale, stopped = r0, 0, None

        for i in range(1, cfg.rounds + 1):
            t = time.perf_counter()
            cur = history[-1]
            prev = history[-2] if len(history) > 1 else None
            # ---- 1-2. planner (current allocation = h(S_{i-1}), the facilities placed), validation, retries, repair
            report(i, cfg.rounds, "planning")
            prompt = planner_prompt(cfg.budget, advice, plan_empty, keys, cur, prev, cfg.max_moves, feedback, minimum)
            attempts, raw, reason, errs = [], None, "", []
            for a in range(cfg.retries + 1):
                p = prompt if a == 0 else (prompt + "\n\nYour previous answer was invalid: " + "; ".join(errs)
                                           + ". Answer again, following every rule.")
                bad_text = None
                try:
                    reply, u = llm(p)
                except LLMReplyError as e:          # not readable: an invalid answer like any other
                    reply, u = _python_dict(e.text), e.usage
                    if reply is None:
                        bad_text = {"reply": (e.text or "")[:3000], "stop_reason": e.stop_reason}
                usage.append(u | {"call": "plan", "round": i})
                # the paper asks for the allocation only; tolerate {"allocation": {...}} too
                raw = (reply["allocation"] if isinstance(reply, dict) and isinstance(reply.get("allocation"), dict)
                       else reply)
                reason = ""
                errs = (validate(raw, keys, cur["placed"], cfg.budget, cfg.max_moves, minimum=minimum) if reply is not None
                        else ["the reply was not one complete JSON object; reply with the JSON object only"])
                attempts.append({"allocation": raw, "errors": errs} | (bad_text or {}))   # keep what could not be read
                if not errs:
                    break
            fixes = []
            if errs:
                alloc, fixes = repair(raw, keys, cur["placed"], cfg.budget, cfg.max_moves, need, minimum)
                if moves(alloc, cur["placed"]) == 0:
                    fixes.append("no valid move after the retries: the allocation stays the same this round")
            else:
                alloc = {k: int(raw[k]) for k in keys}
            # ---- 3. GuidedGreedy
            report(i, cfg.rounds, "placing")
            ids = builder.allocation_ids({k: v for k, v in alloc.items() if v})
            # beta = 0 never overrides: the best site inside the districts asked for. With the minimum respected the
            # first ceil(alpha*b) picks are then greedy's own, so the guarantee stays
            res = guided_greedy(inst, cfg.budget, ids, cfg.alpha, 0.0 if cfg.greedy_minimum else cfg.beta)
            # ---- 4. measure
            r = measure(i, res.sites, alloc, {"reason": reason, "attempts": attempts, "repairs": fixes,
                                              "moves": moves(alloc, cur["placed"])})
            r["prompts"] = {"planner": prompt}
            r["placed_differently"] = {k: [alloc.get(k, 0), r["per_district"][k]["new"]] for k in keys
                                       if alloc.get(k, 0) != r["per_district"][k]["new"]}
            history.append(r)
            # ---- 5-6. feedback for the next round
            if i < cfg.rounds:
                report(i, cfg.rounds, "feedback")
                win = history[-(cfg.window + 1):]
                if cfg.feedback == "verbal":
                    rp = reflection_prompt(cfg.budget, advice, plan_empty, keys, win, cfg.max_moves)
                    r["prompts"]["review"] = rp
                    fb, note = _reflect(llm, rp, usage, i)
                    if not fb:              # two unreadable reviews: use the numbers for this round
                        fb, note = numeric_feedback(win, keys), "review unreadable twice; numeric feedback used"
                    if note:
                        r["feedback_note"] = note
                else:
                    fb = numeric_feedback(win, keys)
                r["feedback"] = fb
                feedback.append(f"After round {i}:\n{fb}")
            r["tokens"] = {"input": sum(x.get("input_tokens", 0) for x in usage if x["round"] == i),
                           "output": sum(x.get("output_tokens", 0) for x in usage if x["round"] == i)}
            r["seconds"] = round(time.perf_counter() - t, 2)
            write(r)
            # ---- early stop
            if _key(r) > _key(best):
                best, stale = r, 0
            else:
                stale += 1
            if cfg.patience and stale >= cfg.patience and i < cfg.rounds:
                stopped = f"no improvement for {cfg.patience} rounds"
                break
    finally:
        log.close()

    planned = history[1:]
    final = planned[-1] if cfg.final == "last" else max(planned, key=_key)
    result = {"run_id": run_id, "final": cfg.final, "final_round": final["round"], "rounds_run": len(planned),
              "stopped_early": stopped,
              "allocation": final["allocation"], "sites": final["sites"], "cells": final.get("cells"),
              "coverage": final["coverage"], "coverage_pct": final["coverage_pct"],
              "alignment": final["alignment"], "scores": final["scores"],
              "greedy": {"coverage": r0["coverage"], "alignment": r0["alignment"], "scores": r0["scores"]},
              "best_round": max(planned, key=_key)["round"],
              "repaired_rounds": [r["round"] for r in planned if r["repairs"]],
              "rounds_placed_differently": [r["round"] for r in planned if r["placed_differently"]],
              "retried_rounds": [r["round"] for r in planned if len(r["attempts"]) > 1],
              "llm_calls": len(usage), "tokens": {"input": sum(u.get("input_tokens", 0) for u in usage),
                                                  "output": sum(u.get("output_tokens", 0) for u in usage)},
              "cost_usd_estimate": cost_usd(usage),
              "finished_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    (out / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    report(len(planned), cfg.rounds, "done")
    return out


def _python_dict(text: str | None):
    """The paper asks for 'a Python dictionary': accept {'A': 1, ...} (single quotes, trailing comma),
    read with ast.literal_eval (data only, never executed). None if there is no such dict."""
    import ast
    if not text:
        return None
    for m in re.finditer(r"\{[^{}]*\}", text):
        try:
            v = ast.literal_eval(m.group(0))
        except (ValueError, SyntaxError):
            continue
        if isinstance(v, dict) and v:
            return v
    return None


def _salvage_feedback(text: str) -> str:
    """The review text from a reply cut off inside {"feedback": "..."}."""
    m = re.search(r'"feedback"\s*:\s*"(.*)', text, re.S)
    if not m:
        return ""
    t = m.group(1)
    t = re.sub(r'"\s*}?\s*$', "", t)
    return t.replace('\\n', "\n").replace('\\"', '"').strip()


def _reflect(llm: LLM, prompt: str, usage: list, rnd: int) -> tuple[str, str | None]:
    """Verbal review; a cut-off reply keeps the text that arrived, an unreadable one is asked again once."""
    for attempt in range(2):
        try:
            reply, u = llm(prompt)
        except LLMReplyError as e:
            usage.append(e.usage | {"call": "reflect", "round": rnd})
            text = _salvage_feedback(e.text)
            if text:
                return text + " [cut off]", f"review cut off ({e.stop_reason}); kept the text that arrived"
            continue
        usage.append(u | {"call": "reflect", "round": rnd})
        fb = str(reply.get("feedback", "")).strip() if isinstance(reply, dict) else ""
        if fb:
            return fb, None if attempt == 0 else "review asked again once"
    return "", None


def _covered_cells(inst, sites) -> np.ndarray:
    m = np.zeros(inst.n_cells, bool)
    for c in sites:
        m[inst.cover.getrow(inst.cand_index[int(c)]).indices] = True
    return np.nonzero(m)[0]


def load_run(run_dir: Path | str) -> dict:
    d = Path(run_dir)
    return {"config": json.loads((d / "config.json").read_text(encoding="utf-8")),
            "rounds": [json.loads(ln) for ln in (d / "rounds.jsonl").read_text(encoding="utf-8").splitlines() if ln],
            "result": json.loads((d / "result.json").read_text(encoding="utf-8")) if (d / "result.json").exists() else None}
