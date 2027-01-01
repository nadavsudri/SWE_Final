"""CLI for the experiments.

  python -m leg.experiments run experiments/bale --dry-run      free check with a stand-in for the model
  python -m leg.experiments run experiments/bale --runs 1       one paid run per configuration first
  python -m leg.experiments run experiments/bale                all runs; finished ones are kept
  python -m leg.experiments figures results/bale                tables and figures again from the saved runs
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from leg.experiments import Runner, load_experiment, rows_of, summarize, tables


def show(out: Path) -> None:
    def ms(s, c, d):
        m, sd = s[c + "_mean"], s[c + "_sd"]
        return "-" if m is None else f"{m:.{d}f}" + (f" ± {sd:.{d}f}" if sd is not None else "")
    print(f"\n{'method':13s} {'b':>3} {'alpha':>5} {'ok':>3} {'failed':>6} {'invalid':>7} {'covered %':>14} {'advice 0-1':>16} {'seconds':>15}")
    for s in summarize(rows_of(out)):
        a = "" if s["alpha"] is None else f"{s['alpha']:g}"
        print(f"{s['method']:13s} {s['b']:>3} {a:>5} {s['ok']:>3} {s['failed']:>6} {s['invalid']:>7} "
              f"{ms(s, 'covered_pct', 1):>14} {ms(s, 'advice', 3):>16} {ms(s, 'seconds', 2):>15}")


def figures(out: Path) -> None:
    try:
        from leg.experiments.plots import draw
    except ImportError:
        print('Figures need matplotlib: pip install -e ".[experiments]", then "figures"')
        return
    print("Figures: " + ", ".join(str(p) for p in draw(out)))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m leg.experiments")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("folder")
    r.add_argument("--runs", type=int, help="LEG runs per configuration (default: experiment.json)")
    r.add_argument("--workers", type=int, default=4, help="LEG runs at the same time")
    r.add_argument("--dry-run", action="store_true", help="stand-in for the model; results go to <name>-dry-run")
    r.add_argument("--out", default="results")
    f = sub.add_parser("figures")
    f.add_argument("results")
    a = p.parse_args(argv)
    if a.cmd == "figures":
        tables(a.results)
        show(Path(a.results))
        figures(Path(a.results))
        return 0
    try:
        run = Runner(load_experiment(a.folder), a.out, dry_run=a.dry_run)
        complete = run.run(a.runs, a.workers)
    except (FileNotFoundError, ValueError, RuntimeError) as e:
        print(f"ERROR: {e}")
        return 1
    show(run.out)
    figures(run.out)
    return 0 if complete else 1


if __name__ == "__main__":
    sys.exit(main())
