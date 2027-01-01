"""Figures for the report, drawn only from the saved runs (results/<name>/logs)."""
from __future__ import annotations

import json
import statistics
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.colors import LinearSegmentedColormap  # noqa: E402

from leg.experiments import rows_of  # noqa: E402

LEG, GRAY, INK, SOFT, GRID = "#257de0", "#666666", "#191919", "#666666", "#e6e6e6"
DIVERGING = LinearSegmentedColormap.from_list("rgb", ["#dc3c3d", "#efefef", "#257de0"])
MARKS = {"greedy": ("s", "greedy"), "ilp": ("^", "optimum (ILP)"), "proportional": ("D", "proportional")}
plt.rcParams.update({"font.size": 9, "text.color": INK, "axes.labelcolor": INK, "axes.edgecolor": "#bbbbbb",
                     "xtick.color": SOFT, "ytick.color": SOFT, "axes.spines.top": False, "axes.spines.right": False,
                     "axes.grid": True, "grid.color": GRID, "grid.linewidth": .7, "axes.axisbelow": True,
                     "axes.titlesize": 10, "axes.titleweight": "bold", "axes.titlelocation": "left"})


def _good(rows, method, b, alpha=None):
    return [r for r in rows if r["method"] == method and r["b"] == b and r["status"] == "ok" and r["valid"]
            and (alpha is None or r["alpha"] == alpha)]


def _title(c):
    return f"b = {c['b']}, α = {c['alpha']:g}"


def _save(fig, out, name, note):
    fig.text(0.01, 0.005, note, fontsize=7.5, color=SOFT, ha="left", va="bottom")
    p = out / f"{name}.png"
    fig.savefig(p, dpi=200, facecolor="white")
    plt.close(fig)
    return p


def tradeoff(rows, configs, out, tag):
    """Coverage against advice score: the price of following the advice."""
    fig, axes = plt.subplots(1, len(configs), figsize=(3.1 * len(configs), 3.5), sharey=True, squeeze=False)
    randoms = []
    for ax, c in zip(axes[0], configs):
        leg = _good(rows, "leg", c["b"], c["alpha"])
        x, y = [r["covered_pct"] for r in leg], [r["advice"] for r in leg]
        ax.scatter(x, y, s=34, color=LEG, alpha=.45, edgecolor="white", linewidth=.8, label="LEG, one run", zorder=3)
        if leg:
            ax.scatter([statistics.fmean(x)], [statistics.fmean(y)], s=110, color=LEG, edgecolor="white",
                       linewidth=1.5, label="LEG, mean", zorder=5)
        for m, (mark, name) in MARKS.items():
            for r in _good(rows, m, c["b"], c["alpha"] if m == "proportional" else None):
                ax.scatter([r["covered_pct"]], [r["advice"]], s=60, marker=mark, color=GRAY, edgecolor="white",
                           linewidth=1.2, label=name, zorder=4)
        rnd = _good(rows, "random", c["b"])
        if rnd:
            randoms.append(f"b = {c['b']}: {statistics.fmean(r['covered_pct'] for r in rnd):.0f}%, "
                           f"{statistics.fmean(r['advice'] for r in rnd):.2f}")
        ax.set_title(_title(c))
        ax.set_xlabel("covered, % of people not covered today")
        ax.margins(.15)
    for b in {c["b"] for c in configs}:              # same budget, same scale
        same = [ax for ax, c in zip(axes[0], configs) if c["b"] == b]
        lo, hi = min(a.get_xlim()[0] for a in same), max(a.get_xlim()[1] for a in same)
        for ax in same:
            ax.set_xlim(lo, hi)
    axes[0][0].set_ylabel("advice score (0–1)")
    h, lab = axes[0][0].get_legend_handles_labels()
    fig.legend(h, lab, loc="upper center", ncol=len(h), frameon=False, fontsize=8.5)
    fig.tight_layout(rect=(0, .04, 1, .92))
    return _save(fig, out, "fig1_tradeoff", f"{tag}Up and right is better. Random placement is far below the view "
                 f"({'; '.join(dict.fromkeys(randoms))}).")


def progress(rows, configs, out, tag):
    """Mean and standard deviation per round."""
    fig, axes = plt.subplots(2, len(configs), figsize=(3.1 * len(configs), 4.6), sharex=True, sharey="row", squeeze=False)
    fig.align_ylabels()
    for j, c in enumerate(configs):
        leg = _good(rows, "leg", c["b"], c["alpha"])
        g = _good(rows, "greedy", c["b"])
        for i, key in enumerate(("covered_pct", "advice")):
            ax = axes[i][j]
            if leg:
                n = [x["round"] for x in leg[0]["rounds"]]
                base = g[0][key] if g and i == 0 else 0      # coverage: points above or below greedy
                v = [[r["rounds"][k][key] - base for r in leg] for k in range(len(n))]
                m = [statistics.fmean(a) for a in v]
                sd = [statistics.stdev(a) if len(a) > 1 else 0 for a in v]
                ax.fill_between(n, [a - s for a, s in zip(m, sd)], [a + s for a, s in zip(m, sd)], color=LEG, alpha=.18,
                                linewidth=0, label="± 1 standard deviation")
                ax.plot(n, m, color=LEG, lw=2, marker="o", ms=4, label="LEG, mean")
                ax.set_xticks(n[::2])
            if g:
                ax.axhline(0 if i == 0 else g[0][key], color=GRAY, lw=1.3, ls="--", label="greedy")
            if i == 0:
                ax.set_title(_title(c))
            else:
                ax.set_xlabel("round (0 = greedy start)")
    axes[0][0].set_ylabel("covered, points vs greedy")
    axes[1][0].set_ylabel("advice score (0–1)")
    h, lab = axes[0][0].get_legend_handles_labels()
    fig.legend(h, lab, loc="upper center", ncol=3, frameon=False, fontsize=8.5)
    fig.tight_layout(rect=(0, .03, 1, .94))
    return _save(fig, out, "fig2_rounds", f"{tag}LEG starts from the greedy plan in round 0.")


def per_advice(rows, configs, out, tag, texts, scored):
    """Which advice LEG gains on and which it gives up, compared with greedy."""
    table = []
    for n in scored:
        line = []
        for c in configs:
            leg, g = _good(rows, "leg", c["b"], c["alpha"]), _good(rows, "greedy", c["b"])
            line.append(statistics.fmean(r["scores"][n - 1] for r in leg) - g[0]["scores"][n - 1] if leg and g else float("nan"))
        table.append(line)
    top = max(.1, max((abs(v) for ln in table for v in ln if v == v), default=.1))
    fig, ax = plt.subplots(figsize=(8.4, .33 * len(scored) + 1.3))
    ax.grid(False)
    ax.imshow(table, cmap=DIVERGING, vmin=-top, vmax=top, aspect="auto")
    for i, ln in enumerate(table):
        for j, v in enumerate(ln):
            if v == v:
                ax.text(j, i, "0" if abs(v) < .005 else f"{v:+.2f}", ha="center", va="center", fontsize=8.5,
                        color="white" if abs(v) > .7 * top else INK)
    ax.set_xticks(range(len(configs)), [_title(c) for c in configs])
    ax.xaxis.tick_top()
    ax.set_yticks(range(len(scored)), [f"{n}. {texts[n - 1]}" for n in scored])
    ax.tick_params(length=0, labelcolor=INK)
    ax.set_xticks([k - .5 for k in range(1, len(configs))], minor=True)
    ax.set_yticks([k - .5 for k in range(1, len(scored))], minor=True)
    ax.grid(which="minor", color="white", linewidth=2)
    ax.tick_params(which="minor", length=0)
    for s in ax.spines.values():
        s.set_visible(False)
    fig.tight_layout(rect=(0, .05, 1, 1))
    return _save(fig, out, "fig3_advice", f"{tag}Mean LEG score minus the greedy score, per advice. Blue: LEG follows it better. Red: worse.")


def draw(out: Path | str) -> list[Path]:
    out = Path(out)
    exp = json.loads((out / "experiment.json").read_text(encoding="utf-8"))
    rows = rows_of(out)
    texts = exp.get("advice_labels") or json.loads((out / "advice_texts.json").read_text(encoding="utf-8"))
    figs = out / "figures"
    figs.mkdir(exist_ok=True)
    tag = "DRY RUN, no model: not a result. " if exp["dry_run"] else ""
    return [tradeoff(rows, exp["configs"], figs, tag), progress(rows, exp["configs"], figs, tag),
            per_advice(rows, exp["configs"], figs, tag, texts, exp["scored_advice"])]
