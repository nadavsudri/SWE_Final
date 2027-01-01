"""The report's figures, from the saved runs of both experiments.

  PYTHONPATH=src python experiments/report_figures.py      -> results/figures/
"""
import csv
import json
import statistics as st
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.lines import Line2D
from matplotlib.patches import Patch

from leg.experiments import load_experiment, prepared_input, rows_of

OUT = Path("results/figures")
BLUE, GREEN, INK, SOFT, GRID = "#257de0", "#00a361", "#191919", "#5f5f5f", "#e8e8e8"
plt.rcParams.update({"font.size": 10, "font.family": ["Arial", "Liberation Sans", "DejaVu Sans"], "text.color": INK,
                     "axes.labelcolor": INK, "axes.edgecolor": "#bbbbbb", "xtick.color": SOFT, "ytick.color": SOFT,
                     "axes.spines.top": False, "axes.spines.right": False, "axes.axisbelow": True,
                     "axes.titlesize": 11, "axes.titleweight": "bold", "axes.titlelocation": "left"})


def pick(rows, method, b, alpha=None):
    return [r for r in rows if r["method"] == method and r["b"] == b and r["status"] == "ok" and r["valid"]
            and (alpha is None or r["alpha"] == alpha)]


def save(fig, name):
    OUT.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT / f"{name}.png", dpi=220, facecolor="white", bbox_inches="tight", pad_inches=.08)
    plt.close(fig)


def bottom_line(first, second, totals):
    """30 new facilities: who is reached, and how much of each advice file is followed."""
    methods = [("leg", "LEG (the paper's method)", BLUE), ("greedy", "Greedy", "#4d4d4d"),
               ("proportional", "Proportional, no language model", "#999999"), ("ilp", "Optimum for coverage", "#cfcfcf")]
    groups = [("People within two hours\nof a facility", second, lambda r: 100 * (totals["covered_population"] + r["covered_people"]) / totals["population"]),
              ("General advice\nfollowed", first, lambda r: 100 * r["advice"]), ("Equity advice\nfollowed", second, lambda r: 100 * r["advice"])]
    fig, ax = plt.subplots(figsize=(7.6, 3.7))
    for g, (_, rows, value) in enumerate(groups):
        for k, (m, _, col) in enumerate(methods):
            mean = st.fmean(value(r) for r in pick(rows, m, 30, 0.0 if m in ("leg", "proportional") else None))
            x = g + (k - 1.5) * .2
            ax.bar(x, mean, .185, color=col, zorder=2)
            ax.text(x, mean + 1.5, f"{mean:.0f}%", ha="center", va="bottom", fontsize=10, fontweight="bold" if m == "leg" else "normal")
    today = 100 * totals["covered_population"] / totals["population"]
    ax.plot([-.42, .42], [today, today], color="#d4602a", lw=1.8, ls=(0, (4, 3)), zorder=3)
    ax.set_xticks(range(3), [g[0] for g in groups])
    ax.tick_params(axis="x", length=0, labelcolor=INK, labelsize=10.5)
    ax.set_ylim(0, 106)
    ax.set_yticks([0, 25, 50, 75, 100], ["0%", "25%", "50%", "75%", "100%"])
    ax.tick_params(axis="y", length=0)
    ax.grid(axis="y", color=GRID, lw=.8)
    ax.spines["left"].set_visible(False)
    handles = [Patch(color=c, label=n) for _, n, c in methods]
    handles.append(Line2D([], [], color="#d4602a", lw=1.8, ls=(0, (4, 3)), label=f"reached today, {today:.0f}%"))
    fig.legend(handles=handles, loc="upper center", ncol=3, frameon=False, fontsize=9.5, bbox_to_anchor=(.5, 1.1))
    save(fig, "fig1_bottom_line")


def maps(second, exp):
    """The greedy plan beside one typical LEG plan, on the real cells."""
    prep = prepared_input(exp)
    with open(prep / "population.csv", newline="") as f:
        cells = {int(r["cell"]): (float(r["lon"]), float(r["lat"])) for r in csv.DictReader(f)}
    reach = {c: {c} for c in cells}
    with open(prep / "pairwise_costs.csv", newline="") as f:
        for r in csv.DictReader(f):
            i, j = int(r["cell_i"]), int(r["cell_j"])
            reach[i].add(j)
            reach[j].add(i)
    with open(prep / "existing.csv", newline="") as f:
        today = set().union(*(reach[int(r["cell"])] for r in csv.DictReader(f)))
    bd = next((exp["folder"] / exp["raw"] / exp["area_id"] / "boundaries").glob("*/districts.geojson"))
    shapes = [f["geometry"] for f in json.loads(bd.read_text(encoding="utf-8"))["features"]]
    leg = pick(second, "leg", 30, 0.0)
    mean = st.fmean(r["advice"] for r in leg)
    typical = min(leg, key=lambda r: abs(r["advice"] - mean))
    lon = np.array([v[0] for v in cells.values()])
    lat = np.array([v[1] for v in cells.values()])
    ids = list(cells)
    fig, axes = plt.subplots(1, 2, figsize=(11, 4.1))
    for ax, r, name in ((axes[0], pick(second, "greedy", 30)[0], "Greedy"), (axes[1], typical, f"LEG (run {typical['run']}, nearest the mean score)")):
        new = set().union(*(reach[c] for c in r["cells"])) - today
        col = np.array([GREEN if c in new else "#a9cbe8" if c in today else "#ececec" for c in ids])
        for g in shapes:
            for poly in ([g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]):
                p = np.array(poly[0])
                ax.plot(p[:, 0], p[:, 1], color="#7d8792", lw=.7, zorder=3)
        ax.scatter(lon, lat, s=1.5, c=col, marker="s", lw=0, zorder=2)
        s = np.array([cells[c] for c in r["cells"]])
        ax.scatter(s[:, 0], s[:, 1], s=30, color="white", edgecolor="#0b5c3a", lw=1.7, zorder=5)
        ax.set_title(name)
        ax.text(0, -.02, f"{r['covered_people']:,} people newly reached, advice score {r['advice']:.2f}", transform=ax.transAxes,
                fontsize=10, color=SOFT, va="top")
        ax.set_aspect(1 / np.cos(np.radians(lat.mean())))
        ax.axis("off")
    fig.legend(handles=[Line2D([], [], marker="o", ls="", mfc="white", mec="#0b5c3a", mew=1.7, ms=6, label="new site"),
                        Patch(color=GREEN, label="newly reached"), Patch(color="#a9cbe8", label="reached today"),
                        Patch(color="#ececec", label="not reached")], loc="lower center", ncol=4, frameon=False, fontsize=9.5,
               bbox_to_anchor=(.5, -.06))
    fig.tight_layout()
    save(fig, "fig2_maps")


if __name__ == "__main__":
    a, b = rows_of("results/bale"), rows_of("results/bale-equity")
    eb = load_experiment("experiments/bale-equity")
    bottom_line(a, b, json.loads(Path("results/bale/experiment.json").read_text(encoding="utf-8"))["input_totals"])
    maps(b, eb)
    print(*sorted(OUT.glob("*.png")), sep="\n")
