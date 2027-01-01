"""CLI for the planning loop (Algorithm 1).

  python -m leg.loop run --prep data/processed/<area>/<run> --advice advice/example.txt --b 10
        [--rounds 10] [--feedback verbal|numeric] [--window 1] [--max-moves 2] [--alpha 0.5] [--beta 1]
        [--final last|best] [--patience 0] [--model claude-haiku-5-5] [--dry-run]
  python -m leg.loop show data/runs/<area>/<run>

--dry-run uses a rule-based stand-in for the LLM (no API key, no cost) to check the pipeline.
"""
from __future__ import annotations

import argparse
import json
import sys

from leg import advice as adv
from leg import loop


def dry_run_llm():
    """Stand-in planner: each round moves one facility to the district with the most people waiting
    per facility, from the district with the fewest; the reflection just restates that."""
    import re

    def llm(prompt: str):
        if prompt.lstrip().startswith("You are reviewing"):
            return {"feedback": "Dry run: no review."}, {"model": "dry-run", "input_tokens": 0, "output_tokens": 0}
        rows = re.findall(r"^(.+?) \| ([\d,]+) \| (\d+)% \|", prompt, re.M)
        people = {n: int(p.replace(",", "")) * (100 - int(c)) / 100 for n, p, c in rows}
        cur = json.loads(re.search(r"Current allocation [^\n]*:\n(\{.*?\})\n", prompt).group(1))
        alloc = {n: int(cur.get(n, 0)) for n in people}
        m = re.search(r"Minimum allocation [^\n]*:\n(\{.*?\})\n", prompt)
        low = json.loads(m.group(1)) if m else {}
        # the paper's rule: move one or two units every round -> always find one valid move
        for need in sorted(people, key=lambda n: -people[n] / (alloc[n] + 1)):
            give = max((n for n in alloc if alloc[n] > low.get(n, 0) and n != need), key=lambda n: alloc[n], default=None)
            if give:
                alloc[give] -= 1
                alloc[need] += 1
                break
        return alloc, {"model": "dry-run", "input_tokens": 0, "output_tokens": 0}
    return llm


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m leg.loop")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--prep", required=True, help="preprocessing run folder")
    r.add_argument("--advice", required=True, help="advice file (prepared with python -m leg.advice prepare)")
    r.add_argument("--b", type=int, required=True, help="budget: number of new facilities")
    r.add_argument("--rounds", type=int, default=10)
    r.add_argument("--feedback", choices=["verbal", "numeric"], default="verbal")
    r.add_argument("--window", type=int, default=1)
    r.add_argument("--max-moves", type=int, default=2, help="facilities moved per round: 1..N (paper: 2); 0 = no upper limit")
    r.add_argument("--alpha", type=float, default=0.5)
    r.add_argument("--beta", type=float, default=1.0)
    r.add_argument("--greedy-minimum", action="store_true",
                   help="the paper's Remark 2 (beta = 1): greedy's first ceil(alpha*b) sites are a minimum, GuidedGreedy is skipped")
    r.add_argument("--final", choices=["last", "best"], default="last")
    r.add_argument("--patience", type=int, default=0, help="stop after N rounds without improvement; 0 = off")
    r.add_argument("--model", default=loop.DEFAULT_LOOP_MODEL)
    r.add_argument("--out", default="data/runs")
    r.add_argument("--advice-root", default="data/advice")
    r.add_argument("--dry-run", action="store_true", help="rule-based stand-in for the LLM, no cost")
    s = sub.add_parser("show")
    s.add_argument("run_dir")
    a = p.parse_args(argv)

    if a.cmd == "show":
        _print_run(loop.load_run(a.run_dir))
        return 0
    try:
        rec = adv.load(a.advice, a.advice_root)
        cfg = loop.LoopConfig(budget=a.b, rounds=a.rounds, feedback=a.feedback, window=a.window,
                              max_moves=a.max_moves or None, alpha=a.alpha, beta=a.beta, final=a.final,
                              greedy_minimum=a.greedy_minimum,
                              patience=a.patience, model="dry-run" if a.dry_run else a.model)
        cfg.check()
        if a.dry_run:
            llm = dry_run_llm()
        else:
            llm = loop.claude_loop_llm(a.model)
        print(f"{a.rounds} rounds, budget {a.b}, {a.feedback} feedback, window {a.window}, "
              f"alpha {a.alpha}, beta {a.beta}, model {cfg.model}")
        out = loop.run_loop(a.prep, rec, cfg, llm, a.out,
                            progress=lambda i, n, st: print(f"  round {i}/{n}: {st}", flush=True)
                            if st in ("planning",) else None)
    except (FileNotFoundError, ValueError, PermissionError, RuntimeError) as e:
        print(f"ERROR: {e}")
        return 1
    print(f"Saved in {out}")
    _print_run(loop.load_run(out))
    return 0


def _print_run(run: dict) -> None:
    rs, res = run["rounds"], run["result"]
    print(f"\n{'round':>5} {'moves':>5} {'fixed':>5} {'as asked':>8} {'people reached':>15} {'vs greedy':>10} {'advice':>7}")
    g = rs[0]["coverage"]
    for r in rs:
        al = f"{r['alignment']:.2f}" if r["alignment"] is not None else "-"
        mv = r.get("moves", "-")
        fx = ("yes" if r.get("repairs") else "") if r["round"] else ""
        tag = " greedy" if r["round"] == 0 else ""
        asked = "" if r["round"] == 0 else ("no" if r.get("placed_differently") else "yes")
        print(f"{r['round']:>5} {mv!s:>5} {fx:>5} {asked:>8} {r['coverage']:>15,.0f} {100 * (r['coverage'] / g - 1) if g else 0:>9.1f}% {al:>7}{tag}")
    if res:
        cost = res["cost_usd_estimate"]
        print(f"\nFinal ({res['final']}): round {res['final_round']}; people reached {res['coverage']:,.0f} "
              f"({res['coverage_pct']:.1f}% of those not covered today); advice {res['alignment'] if res['alignment'] is not None else '-'}"
              f"{'; stopped early: ' + res['stopped_early'] if res['stopped_early'] else ''}")
        print(f"LLM calls {res['llm_calls']}, tokens {res['tokens']['input']:,} in / {res['tokens']['output']:,} out"
              + (f", about ${cost:.4f}" if cost is not None else ""))


if __name__ == "__main__":
    sys.exit(main())
