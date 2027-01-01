"""Algorithm 1: allocation rules, the loop with a scripted planner, saved files, CLI dry run."""
import json

import pytest

from leg import loop
from leg.loop.allocation import moves, repair, validate
from leg.prep import PrepParams, build
from test_prep import AREA, make_inputs

GOOD = "def score(plan):\n    ds = plan['districts']\n    return sum(1 for d in ds if d['new_facilities'] >= 1) / len(ds)\n"
KEYS = ["A", "B", "C"]


# ---------------------------------------------------------------- allocation rules
def test_validate():
    prev = {"A": 2, "B": 1, "C": 0}
    assert validate({"A": 1, "B": 1, "C": 1}, KEYS, prev, 3, 2) == []
    assert "sum to 4" in validate({"A": 2, "B": 1, "C": 1}, KEYS, prev, 3, 2)[0]
    assert "missing" in validate({"A": 3}, KEYS, prev, 3, 2)[0]
    assert "unknown" in validate({"A": 1, "B": 1, "C": 1, "Z": 0}, KEYS, prev, 3, 2)[0]
    assert "whole numbers" in validate({"A": 1.5, "B": 1, "C": 0}, KEYS, prev, 3, 2)[0]
    assert "at most 1 may change" in validate({"A": 0, "B": 1, "C": 2}, KEYS, prev, 3, 1)[0]
    assert validate({"A": 0, "B": 0, "C": 3}, KEYS, prev, 3, None) == []
    assert "JSON object" in validate(None, KEYS, prev, 3, 2)[0]
    assert moves({"A": 0, "B": 1, "C": 2}, prev) == 2


def test_repair():
    prev, need = {"A": 2, "B": 1, "C": 0}, {"A": 10, "B": 50, "C": 100}
    a, log = repair({"A": 2, "B": 2, "C": 2, "Z": 1}, KEYS, prev, 3, None, need)    # over budget, unknown
    assert sum(a.values()) == 3 and any("unknown" in x for x in log)
    a, _ = repair({"A": 0, "B": 1}, KEYS, prev, 3, None, need)                    # missing C, under budget
    assert sum(a.values()) == 3 and a["C"] == 2                                  # C kept 0, gets the 2 missing (most need)
    a, log = repair({"A": 0, "B": 0, "C": 3}, KEYS, prev, 3, 1, need)             # 3 moves, limit 1
    assert moves(a, prev) == 1 and sum(a.values()) == 3 and a["C"] == 1 and "cut" in log[-1]
    a, log = repair("nonsense", KEYS, prev, 3, 2, need)
    assert a == prev


# ---------------------------------------------------------------- the loop
@pytest.fixture
def run(tmp_path):
    wp, bd, fc, fr, parents = make_inputs(tmp_path / "raw")
    return build(wp, bd, [fc], fr, AREA, tmp_path / "out", "ETH_t", PrepParams(max_minutes=30), parents=parents)


REC = {"advice_file": "a.txt", "advice_sha256": "x",
       "items": [{"advice": "one facility per district", "measurable": True, "check": {"passed": True},
                  "code": GOOD, "used": True},
                 {"advice": "near the main road", "measurable": False, "check": None, "code": None, "used": False}]}


class Script:
    """Planner answers in order; reflection calls answer a fixed text. Records every prompt."""

    def __init__(self, answers):
        self.answers, self.prompts = list(answers), []

    def __call__(self, prompt):
        self.prompts.append(prompt)
        u = {"model": "claude-haiku-5-5", "input_tokens": 1000, "output_tokens": 100}
        if prompt.startswith("You are reviewing"):
            return {"feedback": "West has everything; move one to East."}, u
        return self.answers.pop(0), u          # the paper's format: the allocation dict only


def test_loop_verbal(run, tmp_path):
    # greedy (round 0) places West 1, East 1. beta = 0: every district site passes the check, so the
    # placement follows the request and h(S) equals the allocation asked for.
    llm = Script([{"West": 2, "East": 0}, {"West": 9, "East": 9}, {"West": 1, "East": 1}])
    cfg = loop.LoopConfig(budget=2, rounds=2, feedback="verbal", max_moves=2, alpha=0.0, beta=0.0)
    out = loop.run_loop(run, REC, cfg, llm, tmp_path / "runs")
    r = loop.load_run(out)
    rs, res = r["rounds"], r["result"]
    assert [x["round"] for x in rs] == [0, 1, 2] and rs[0]["source"] == "greedy"
    assert rs[0]["placed"] == {"West": 1, "East": 1}
    assert rs[1]["placed"] == {"West": 2, "East": 0} and rs[1]["scores"] == [0.5, None]
    assert rs[1]["feedback"].startswith("West has")
    assert len(rs[2]["attempts"]) == 2 and "sum to 18" in rs[2]["attempts"][0]["errors"][0]   # asked again
    assert res["retried_rounds"] == [2] and res["repaired_rounds"] == [] and res["final_round"] == 2
    # 2 plan rounds + 1 retry + 1 reflection (none after the last round)
    assert res["llm_calls"] == 4 and res["tokens"]["input"] == 4000
    assert res["cost_usd_estimate"] == pytest.approx(4000 * 0.1 / 1e6 + 400 * 0.5 / 1e6)
    plans = [p for p in llm.prompts if p.startswith("You are planning")]
    review = next(p for p in llm.prompts if p.startswith("You are reviewing"))
    # the paper's planner inputs: current allocation h(S_i), previous allocation, move one or two units
    assert 'Current allocation (new facilities per district, round 0):\n{"West": 1, "East": 1}' in plans[0]
    assert "none (the current allocation is the greedy solution)" in plans[0]
    assert 'round 1):\n{"West": 2, "East": 0}' in plans[1] and 'Previous allocation (round 0):\n{"West": 1, "East": 1}' in plans[1]
    assert "either one or two units" in plans[0] and "Output only the updated district allocation" in plans[0]
    assert "Feedback on earlier rounds" in plans[1] and "West has everything" in plans[1]
    assert "people newly within reach" not in plans[0] and "advice scores" not in plans[1]   # coverage only via feedback
    assert "near the main road" in plans[0]                     # unmeasured advice is still read
    assert "existing facilities" in plans[0]                    # part of the planner's consideration
    # the paper's reflection inputs: allocation difference and coverage difference
    assert 'allocation difference vs round 0: {"West": 1, "East": -1}' in review and "coverage difference vs round 0" in review
    cfgj = r["config"]
    assert cfgj["budget"] == 2 and cfgj["scored"] == [True, False] and cfgj["districts"] == ["West", "East"]


def test_loop_numeric_repair_and_best(run, tmp_path):
    llm = Script([{"West": 2, "East": 0}, {"West": 7}, {"West": 7}, {"West": 7}, {"West": 1, "East": 1}])
    cfg = loop.LoopConfig(budget=2, rounds=3, feedback="numeric", window=2, max_moves=1, final="best",
                          retries=2, alpha=0.0, beta=0.0)
    out = loop.run_loop(run, REC, cfg, llm, tmp_path / "runs")
    r = loop.load_run(out)
    rs, res = r["rounds"], r["result"]
    assert not any(p.startswith("You are reviewing") for p in llm.prompts)   # numeric: no reflection call
    fb = rs[1]["feedback"]
    assert "Advice scores" in fb and "#2 not scored" in fb and 'Allocation difference vs the previous round: {"West": 1, "East": -1}' in fb
    # round 2: three bad answers -> repaired; the repair can only keep the allocation (0 moves) and says so
    assert len(rs[2]["attempts"]) == 3 and res["repaired_rounds"] == [2]
    assert sum(rs[2]["allocation"].values()) == 2 and "no valid move" in rs[2]["repairs"][-1]
    assert moves(rs[3]["placed"], rs[2]["placed"]) == 1
    best = max(rs[1:], key=lambda x: (x["alignment"], x["coverage"]))
    assert res["final"] == "best" and res["final_round"] == best["round"] and res["alignment"] == best["alignment"]


def test_loop_early_stop(run, tmp_path):
    same = {"West": 2, "East": 0}
    llm = Script([same] * 40)
    cfg = loop.LoopConfig(budget=2, rounds=10, feedback="numeric", max_moves=2, patience=2, alpha=0.0, beta=0.0)
    res = loop.load_run(loop.run_loop(run, REC, cfg, llm, tmp_path / "runs"))["result"]
    assert res["rounds_run"] < 10 and "no improvement" in res["stopped_early"]


def test_config_checked():
    for bad in [dict(rounds=0), dict(feedback="loud"), dict(window=11), dict(alpha=2), dict(final="first"),
                dict(max_moves=0)]:
        with pytest.raises(ValueError):
            loop.LoopConfig(budget=2, **bad).check()


def test_cli_dry_run(run, tmp_path, capsys):
    from leg import advice as adv
    from leg.loop.__main__ import main
    f = tmp_path / "advice.txt"
    f.write_text("one facility per district\n")
    root = tmp_path / "adv"
    adv.prepare(f, run, budget=2, root=root,
                llm=lambda p: ({"items": [{"measurable": True, "interpretation": "x", "code": GOOD}]},
                               {"model": "fake", "input_tokens": 1, "output_tokens": 1}))
    assert main(["run", "--prep", str(run), "--advice", str(f), "--advice-root", str(root), "--b", "3",
                 "--rounds", "3", "--dry-run", "--out", str(tmp_path / "runs")]) == 0
    out = capsys.readouterr().out
    assert "greedy" in out and "Final (last): round 3" in out and "about $0.0000" in out
    rounds = [json.loads(x) for x in next((tmp_path / "runs").glob("*/*/rounds.jsonl")).read_text().splitlines()]
    assert not any(r.get("repairs") for r in rounds) and all(len(r.get("attempts", [1])) == 1 for r in rounds)
    run_dir = next((tmp_path / "runs").glob("*/*"))
    assert main(["show", str(run_dir)]) == 0
    assert main(["run", "--prep", str(run), "--advice", str(tmp_path / "missing.txt"), "--b", "3", "--dry-run"]) == 1


def test_unreadable_replies_do_not_stop_the_run(run, tmp_path):
    from leg.llm.claude import LLMReplyError
    usage = {"model": "claude-haiku-5-5", "input_tokens": 10, "output_tokens": 3000, "stop_reason": "max_tokens"}
    calls = {"plan": 0, "reflect": 0}

    def llm(prompt):
        if prompt.startswith("You are reviewing"):
            calls["reflect"] += 1
            if calls["reflect"] == 1:   # round 1: cut off inside the text -> keep what arrived
                raise LLMReplyError("cut", '{"feedback": "Round 1 helps East. Next, move one', "max_tokens", usage)
            raise LLMReplyError("cut", "I think that", "max_tokens", usage)   # round 2: nothing usable, twice
        calls["plan"] += 1
        if calls["plan"] == 1:          # first planner answer unreadable -> asked again
            raise LLMReplyError("cut", '{"West": 1', "max_tokens", usage)
        cur = prompt.split("Current allocation")[1].split("\n")[1]
        nxt = {"West": 1, "East": 1} if '"West": 2' in cur else {"West": 2, "East": 0}   # one move each round
        return nxt, usage | {"stop_reason": "end_turn"}

    cfg = loop.LoopConfig(budget=2, rounds=3, feedback="verbal", max_moves=2, alpha=0.0, beta=0.0)
    rs = loop.load_run(loop.run_loop(run, REC, cfg, llm, tmp_path / "runs"))["rounds"]
    assert "not one complete JSON object" in rs[1]["attempts"][0]["errors"][0] and len(rs[1]["attempts"]) == 2
    assert rs[1]["feedback"].startswith("Round 1 helps East") and "cut off" in rs[1]["feedback_note"]
    assert "Advice scores" in rs[2]["feedback"] and "numeric feedback used" in rs[2]["feedback_note"]
    assert calls["reflect"] == 3 and len(rs) == 4


def test_parse_json_takes_the_first_complete_object():
    from leg.llm.claude import parse_json
    assert parse_json('Sure! {"a": {"b": 1}} and {"c": 2}') == {"a": {"b": 1}}
    assert parse_json('{"a": {"b": 1}') == {"b": 1}      # outer cut off: the inner one is complete
    assert parse_json("nothing") is None


def test_planner_sees_the_facilities_placed(run, tmp_path, monkeypatch):
    """When the placement differs from the request, the next prompt's current allocation is h(S),
    what was placed, as in the paper; the record keeps both. (The synthetic grid is too uniform for
    GuidedGreedy to override a request, so placement is replaced by plain greedy here.)"""
    from leg.algo.greedy import greedy
    monkeypatch.setattr(loop, "guided_greedy", lambda inst, b, ids, a, bt: greedy(inst, b))
    llm = Script([{"West": 2, "East": 0}, {"West": 2, "East": 0}])
    cfg = loop.LoopConfig(budget=2, rounds=2, feedback="verbal", max_moves=2)
    r = loop.load_run(loop.run_loop(run, REC, cfg, llm, tmp_path / "runs"))
    rs = r["rounds"]
    assert rs[1]["allocation"] == {"West": 2, "East": 0} and rs[1]["placed"] == {"West": 1, "East": 1}
    assert rs[1]["placed_differently"] == {"West": [2, 1], "East": [0, 1]}
    plan2 = [p for p in llm.prompts if p.startswith("You are planning")][1]
    assert 'round 1):\n{"West": 1, "East": 1}' in plan2 and "asked" not in plan2
    assert r["result"]["rounds_placed_differently"] == [1, 2]


def test_python_dict_answer_is_read_and_unreadable_answers_are_kept(run, tmp_path):
    from leg.llm.claude import LLMReplyError
    from leg.loop import _python_dict
    assert _python_dict("Here:\n```python\n{'West': 2, 'East': 0,}\n```") == {"West": 2, "East": 0}
    assert _python_dict("no dict here") is None and _python_dict("{__import__('os')}") is None
    calls = {"n": 0}

    def llm(prompt):
        u = {"model": "fake", "input_tokens": 1, "output_tokens": 1}
        if prompt.startswith("You are reviewing"):
            return {"feedback": "ok"}, u
        calls["n"] += 1
        if calls["n"] == 1:
            raise LLMReplyError("x", "I think West should get more. Final answer below", "end_turn", u)
        raise LLMReplyError("x", "{'West': 2, 'East': 0}", "end_turn", u)
    cfg = loop.LoopConfig(budget=2, rounds=1, feedback="verbal", alpha=0.0, beta=0.0)
    rs = loop.load_run(loop.run_loop(run, REC, cfg, llm, tmp_path / "runs"))["rounds"]
    a = rs[1]["attempts"]
    assert a[0]["reply"].startswith("I think West") and a[0]["stop_reason"] == "end_turn"
    assert a[1]["errors"] == [] and "reply" not in a[1] and rs[1]["placed"] == {"West": 2, "East": 0}


# ---------------------------------------------------------------- the paper's Remark 2: greedy's sites as a minimum
def test_minimum_in_validate_and_repair():
    prev, low, need = {"A": 2, "B": 1, "C": 0}, {"A": 2, "B": 0, "C": 0}, {"A": 10, "B": 50, "C": 100}
    assert "A needs at least 2" in validate({"A": 1, "B": 1, "C": 1}, KEYS, prev, 3, 2, minimum=low)[0]
    assert validate({"A": 2, "B": 0, "C": 1}, KEYS, prev, 3, 2, minimum=low) == []
    for raw in ({"A": 0, "B": 0, "C": 3}, {"A": 1, "B": 3, "C": 3}, {}, "nonsense"):
        for limit in (1, 2, None):
            a, _ = repair(raw, KEYS, prev, 3, limit, need, low)
            assert sum(a.values()) == 3 and all(a[k] >= low[k] for k in KEYS)


def test_greedy_minimum_keeps_greedys_sites_and_follows_the_model(run, tmp_path):
    from leg.advice.plan import PlanBuilder
    from leg.algo import greedy
    first = PlanBuilder.from_run(run)
    top = greedy(PlanBuilder.from_run(run, 30).inst, 1).sites[0]
    home = first.id_to_key[int(first.inst.district[int(top)])]
    other = "East" if home == "West" else "West"
    # greedy gives one each. Moving the minimum away is refused, moving the other one is placed as asked
    llm = Script([{home: 0, other: 2}, {home: 2, other: 0}])
    cfg = loop.LoopConfig(budget=2, rounds=1, alpha=0.5, beta=1.0, greedy_minimum=True, max_minutes=30)
    r = loop.load_run(loop.run_loop(run, REC, cfg, llm, tmp_path / "runs"))
    x = r["rounds"][1]
    assert r["config"]["greedy_minimum"] and "Minimum allocation" in llm.prompts[0]
    assert "below the minimum" in x["attempts"][0]["errors"][0] and len(x["attempts"]) == 2
    assert x["placed"] == {home: 2, other: 0} and x["placed_differently"] == {} and x["sites"][0] == int(top)


def test_greedy_minimum_needs_beta_one_and_is_off_by_default(run, tmp_path):
    with pytest.raises(ValueError, match="beta = 1"):
        loop.LoopConfig(budget=2, beta=0.5, greedy_minimum=True).check()
    llm = Script([{"West": 2, "East": 0}])
    loop.run_loop(run, REC, loop.LoopConfig(budget=2, rounds=1), llm, tmp_path / "runs")
    assert "Minimum allocation" not in llm.prompts[0]
