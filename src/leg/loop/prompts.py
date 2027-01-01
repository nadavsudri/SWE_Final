"""Prompts for the loop, following the paper. Prompt_i = P_Fix || P_Editable,i (Eqs. 6-7).

Planner inputs (paper, appendix prompt): district names, budget, advice, population per district,
initial coverage per district, current allocation, previous allocation (+ minimum allocation, only
with greedy_minimum, the paper's Remark 2). Ours adds existing facilities per district (part
of the planner's consideration, and advice may refer to it) and "fully inside the area" (free-polygon mode).
"Allocation" is h(S): new facilities actually placed per district. The planner moves one or two units
and outputs only the updated allocation.

Reflection inputs (paper): the advice, allocation difference (Delta h) and coverage difference
(Delta f) between the current and previous run(s).
"""
from __future__ import annotations

import json

PLANNER = """You are planning where to build {budget} new health facilities in an area of {n} districts.
An allocation says how many new facilities each district gets; an algorithm places them at the best
locations inside each district. A facility serves everyone within a two-hour walk. Improve the
allocation so that it follows the experts' advice better and reaches more people.

Expert advice:
{advice}

Districts (people = living in the district; covered today = share within a two-hour walk of an existing facility):
{table}
{partial_note}
Current allocation (new facilities per district, round {round}):
{current}
Previous allocation{prev_round}:
{previous}
{minimum}
Rules:
- Move {moves_rule} between districts, compared with the current allocation.
- Give every district listed above, using its exact name, with a whole number >= 0 (0 if none).
- The numbers must sum to {budget}.

{feedback}Output only the updated district allocation, as one JSON object:
{{"<district>": <count>, ...}}"""

REFLECTION = """You are reviewing successive plans for where to build {budget} new health facilities.
An allocation says how many new facilities each district gets; an algorithm places them at the best
locations inside each district. A facility serves everyone within a two-hour walk.

Expert advice:
{advice}

Districts (people; covered today; existing facilities):
{table}

{history}

Describe the differences between the current and previous run and give instructions to improve.
Weigh the alignment of the current allocation and the previous allocation with each of the advice
sentences, and propose adjustments (moving {moves_rule}) that improve both alignment with the advice
and total coverage. Name the districts.

Keep it short: at most 150 words. Reply with one JSON object only, nothing before or after it:
{{"feedback": "<your review and instructions>"}}"""

NO_PREVIOUS = "Improve the previous solution with respect to following the advice and with respect to total coverage."


def advice_list(items: list[str]) -> str:
    return "\n".join(f"{i}. {a}" for i, a in enumerate(items, 1))


def district_table(plan: dict, keys: list[str]) -> str:
    by = {d["name"]: d for d in plan["districts"]}
    lines = ["name | people | covered today | existing facilities | fully inside the area"]
    for k in keys:
        d = by[k]
        lines.append(f"{k} | {d['population']:,} | {d['coverage_before_pct']:.0f}% | {d['existing_facilities']} | "
                     f"{'yes' if d['fully_inside'] else 'no'}")
    return "\n".join(lines)


def partial_note(plan: dict, keys: list[str]) -> str:
    part = [d["name"] for d in plan["districts"] if d["name"] in keys and not d["fully_inside"]]
    if not part:
        return ""
    return (f"\nNote: {len(part)} district(s) are only partly inside the planning area "
            f"({', '.join(part[:5])}{'...' if len(part) > 5 else ''}); apply the advice to the fully inside ones.\n")


def moves_rule(max_moves: int | None) -> str:
    if max_moves is None:
        return "at least one unit (facility)"
    if max_moves == 1:
        return "exactly one unit (facility)"
    if max_moves == 2:
        return "either one or two units (facilities)"
    return f"between one and {max_moves} units (facilities)"


def fmt(alloc: dict[str, int], keys: list[str]) -> str:
    return json.dumps({k: alloc.get(k, 0) for k in keys}, ensure_ascii=False)


def diff(cur: dict[str, int], prev: dict[str, int], keys: list[str]) -> dict[str, int]:
    return {k: cur.get(k, 0) - prev.get(k, 0) for k in keys if cur.get(k, 0) != prev.get(k, 0)}


def planner_prompt(budget: int, advice: list[str], plan0: dict, keys: list[str], current: dict,
                   previous: dict | None, max_moves: int | None, feedback: list[str],
                   minimum: dict[str, int] | None = None) -> str:
    fb = ""
    if feedback:
        fb = "Feedback on earlier rounds (oldest first):\n" + "\n\n".join(feedback) + "\n\n"
    return PLANNER.format(
        budget=budget, n=len(keys), advice=advice_list(advice), table=district_table(plan0, keys),
        partial_note=partial_note(plan0, keys), round=current["round"], current=fmt(current["placed"], keys),
        prev_round=f" (round {previous['round']})" if previous else "",
        previous=fmt(previous["placed"], keys) if previous else "none (the current allocation is the greedy solution)",
        minimum=("Minimum allocation (chosen by the greedy algorithm for coverage; no district may get less than this):\n"
                 + fmt(minimum, keys) + "\n") if minimum else "",
        moves_rule=moves_rule(max_moves), feedback=fb)


def history_text(history: list[dict], keys: list[str]) -> str:
    """The rounds in the window, oldest first, with allocation and coverage differences (Eq. 5)."""
    out = []
    for j, r in enumerate(history):
        label = "Current" if j == len(history) - 1 else ("Previous" if j == len(history) - 2 else "Earlier")
        out.append(f"{label} allocation (round {r['round']}): {fmt(r['placed'], keys)}\n"
                   f"  people newly within reach: {r['coverage']:,.0f}")
        if j:
            p = history[j - 1]
            out.append(f"  allocation difference vs round {p['round']}: "
                       f"{json.dumps(diff(r['placed'], p['placed'], keys), ensure_ascii=False) or '{}'}\n"
                       f"  coverage difference vs round {p['round']}: {r['coverage'] - p['coverage']:+,.0f} people")
    return "\n".join(out)


def reflection_prompt(budget: int, advice: list[str], plan0: dict, keys: list[str], history: list[dict],
                      max_moves: int | None) -> str:
    return REFLECTION.format(budget=budget, advice=advice_list(advice), table=district_table(plan0, keys),
                             history=history_text(history, keys), moves_rule=moves_rule(max_moves))


def numeric_feedback(history: list[dict], keys: list[str]) -> str:
    """Numeric variant (our definition; the paper leaves the format open): the same differences as the
    verbal one, plus every advice score from the approved functions, computed by code (no LLM call)."""
    cur, prev = history[-1], history[-2] if len(history) > 1 else None
    lines = [f"After round {cur['round']}: people newly within reach {cur['coverage']:,.0f}"
             + (f" (coverage difference {cur['coverage'] - prev['coverage']:+,.0f} vs round {prev['round']})" if prev else "")]
    if prev:
        d = diff(cur["placed"], prev["placed"], keys)
        lines.append("Allocation difference vs the previous round: " + (json.dumps(d, ensure_ascii=False) if d else "none"))
    if cur.get("scores") is not None:
        parts = []
        for i, v in enumerate(cur["scores"]):
            if v is None:
                parts.append(f"#{i + 1} not scored")
                continue
            p = prev["scores"][i] if prev and prev.get("scores") else None
            parts.append(f"#{i + 1} {v:.2f}" + (f" ({v - p:+.2f})" if p is not None else ""))
        lines.append("Advice scores (0 = ignores the advice, 1 = follows it): " + ", ".join(parts))
        if cur["alignment"] is not None:
            lines.append(f"Mean advice score {cur['alignment']:.2f}"
                         + (f" ({cur['alignment'] - prev['alignment']:+.2f})"
                            if prev and prev.get("alignment") is not None else ""))
    for r in history[:-2][::-1]:
        if r.get("alignment") is not None:
            lines.append(f"(round {r['round']}: reach {r['coverage']:,.0f}, mean advice score {r['alignment']:.2f})")
    return "\n".join(lines)
