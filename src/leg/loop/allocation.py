"""The planner's allocation: {district name: number of new facilities}. Validation and repair.

The paper's rules (Prompt P_Fix): every district appears as a key, values are non-negative
integers, they sum to the budget, and "move either one or two units between districts": at least
`min_moves` (1) and at most `max_moves` (2) facilities change district per round.
The paper lets the model retry but gives no fallback; ours is `repair()`, deterministic and logged.
"""
from __future__ import annotations


def moves(new: dict[str, int], prev: dict[str, int]) -> int:
    """Facilities that changed district: the sum of the increases (= sum of decreases at equal totals)."""
    keys = set(new) | set(prev)
    return sum(max(new.get(k, 0) - prev.get(k, 0), 0) for k in keys)


def validate(raw, keys: list[str], prev: dict[str, int], budget: int, max_moves: int | None,
             min_moves: int = 1, minimum: dict[str, int] | None = None) -> list[str]:
    """Problems with the model's allocation, as short sentences it can act on (empty = valid)."""
    if not isinstance(raw, dict):
        return ["the allocation must be a JSON object {district: count}"]
    errs = []
    unknown = [k for k in raw if k not in keys]
    if unknown:
        errs.append(f"unknown districts: {', '.join(map(str, unknown[:5]))} (use the names exactly as listed)")
    missing = [k for k in keys if k not in raw]
    if missing:
        errs.append(f"missing districts (give 0 if none): {', '.join(missing[:5])}"
                    + (f" and {len(missing) - 5} more" if len(missing) > 5 else ""))
    bad = [k for k, v in raw.items() if isinstance(v, bool) or not isinstance(v, int) or v < 0]
    if bad:
        errs.append(f"counts must be whole numbers >= 0: {', '.join(map(str, bad[:5]))}")
    low = [] if bad or not minimum else [k for k in keys if k in raw and raw[k] < minimum.get(k, 0)]
    if low:
        errs.append("below the minimum allocation: " + ", ".join(f"{k} needs at least {minimum[k]}" for k in low[:5]))
    if not bad:
        total = sum(v for k, v in raw.items() if k in keys)
        if total != budget:
            errs.append(f"the counts sum to {total}, they must sum to the budget {budget}")
        elif not unknown:
            m = moves(raw, prev)
            if max_moves is not None and m > max_moves:
                errs.append(f"{m} facilities changed district; at most {max_moves} may change per round")
            elif m < min_moves:
                errs.append("nothing changed: move at least one facility to another district")
    return errs


def repair(raw, keys: list[str], prev: dict[str, int], budget: int, max_moves: int | None,
           need: dict[str, float], minimum: dict[str, int] | None = None) -> tuple[dict[str, int], list[str]]:
    """Turn any answer into a valid allocation, as close to the model's intent as the rules allow.
    need[k] = people not yet covered in district k (used to place missing facilities).
    minimum[k] = fewest facilities district k may have (prev must respect it).
    Returns (allocation, what was changed)."""
    log, low = [], minimum or {}
    raw = raw if isinstance(raw, dict) else {}
    alloc = {}
    for k in keys:
        v = raw.get(k, prev.get(k, 0))
        if k not in raw:
            log.append(f"{k}: missing, kept {prev.get(k, 0)}")
        try:
            iv = max(int(round(float(v))), 0)
        except (TypeError, ValueError):
            iv = prev.get(k, 0)
            log.append(f"{k}: {v!r} is not a number, kept {iv}")
        else:
            if iv != v:
                log.append(f"{k}: {v!r} -> {iv}")
        if iv < low.get(k, 0):
            log.append(f"{k}: {iv} -> {low[k]} (minimum)")
            iv = low[k]
        alloc[k] = iv
    if any(k not in keys for k in raw):
        log.append(f"dropped unknown districts: {', '.join(str(k) for k in raw if k not in keys)}")

    # sum: remove from the largest increases over the previous round, add where most people wait
    while sum(alloc.values()) > budget:
        k = max(keys, key=lambda k: (alloc[k] - prev.get(k, 0), alloc[k], k) if alloc[k] > low.get(k, 0) else (-10**9, 0, k))
        alloc[k] -= 1
        log.append(f"{k}: -1 (over budget)")
    while sum(alloc.values()) < budget:
        k = max(keys, key=lambda k: (need.get(k, 0) / (alloc[k] + 1), k))
        alloc[k] += 1
        log.append(f"{k}: +1 (under budget)")

    # moves: keep the model's biggest changes, one facility at a time, up to max_moves
    if max_moves is not None and moves(alloc, prev) > max_moves:
        want = {k: alloc[k] - prev.get(k, 0) for k in keys}
        out = {k: prev.get(k, 0) for k in keys}
        for _ in range(max_moves):
            up = max((k for k in keys if want[k] > 0), key=lambda k: (want[k], k), default=None)
            down = max((k for k in keys if want[k] < 0 and out[k] > 0), key=lambda k: (-want[k], k), default=None)
            if up is None or down is None:
                break
            out[up] += 1
            out[down] -= 1
            want[up] -= 1
            want[down] += 1
        log.append(f"{moves(alloc, prev)} moves cut to {moves(out, prev)} (limit {max_moves}): kept the largest changes")
        alloc = out
    return alloc, log
