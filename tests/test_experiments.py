"""The experiment runner, on the small real Wollo area with a stand-in for the model."""
import csv
import json
import shutil
from pathlib import Path

import pytest
import requests

from leg import experiments as ex
from leg.experiments.__main__ import main
from leg.loop.__main__ import dry_run_llm

DATA = Path(__file__).parent / "e2e_data"


@pytest.fixture
def folder(tmp_path):
    d = tmp_path / "exp"
    shutil.copytree(DATA / "raw", d / "raw")
    items = json.loads((DATA / "claude_scoring_reply.json").read_text())["items"]
    (d / "scoring.json").write_text(json.dumps({"items": items}))
    (d / "advice.txt").write_text("\n".join(i["advice"] for i in items))
    area = d / "raw" / "eth_e2e-wollo"
    inputs = {s: next((area / s).iterdir()).name for s in ("boundaries", "friction", "osm_facilities")}
    (d / "experiment.json").write_text(json.dumps({
        "name": "t", "area_id": "eth_e2e-wollo", "inputs": inputs | {"worldpop_2026": next((area / "worldpop").iterdir()).name},
        "configs": [{"b": 4, "alpha": 0.0}, {"b": 4, "alpha": 0.5}], "runs": 2,
        "leg": {"beta": 1.0, "rounds": 2, "feedback": "verbal", "window": 1, "max_moves": 2, "final": "last",
                "model": "claude-haiku-5-5"},
        "random_seeds": [0, 1, 2], "ilp_time_limit_s": 60, "not_scored": {"4": "test"}}))
    return d


def runner(folder, factory=dry_run_llm):
    t = folder.parent
    return ex.Runner(ex.load_experiment(folder), t / "results", t / "processed", llm_factory=factory, say=lambda *_: None)


def table(r, name="runs"):
    with open(r.out / f"{name}.csv", newline="") as f:
        return list(csv.DictReader(f))


def http_error(code):
    resp = requests.Response()
    resp.status_code = code
    return requests.HTTPError(str(code), response=resp)


def test_full_run_tables_and_resume(folder):
    r = runner(folder)
    assert r.run(runs=1, workers=2)
    assert r.run(workers=2)                                  # continues: only run 2 is new
    rows = table(r)
    count = {m: sum(x["method"] == m for x in rows) for m in ex.METHODS}
    assert count == {"leg": 4, "greedy": 1, "ilp": 1, "proportional": 2, "random": 3}
    assert all(x["status"] == "ok" and x["valid"] == "True" for x in rows)
    best = float(next(x["covered_pct"] for x in rows if x["method"] == "ilp"))
    assert all(float(x["covered_pct"]) <= best + 1e-3 for x in rows)
    assert [x["seed"] for x in rows if x["method"] == "random"] == ["0", "1", "2"]
    assert {x["advice_no"] for x in table(r, "advice")} == {"1", "2", "3", "5"}    # 4: switched off, 6: not measurable
    assert len(table(r, "rounds")) == 4 * 3
    s = next(x for x in table(r, "summary") if x["method"] == "leg" and x["alpha"] == "0.0")
    assert s["ok"] == "2" and s["failed"] == "0" and s["advice_sd"] != ""
    # a new process reuses the prepared input and finds nothing left to do
    before = sorted(p.name for p in r.logs.iterdir())
    again = runner(folder, factory=lambda: pytest.fail("no model call expected"))
    assert again.prep == r.prep and again.run() and sorted(p.name for p in r.logs.iterdir()) == before


def test_failed_run_is_kept_and_replaced(folder):
    made = []

    def factory():
        made.append(1)
        if len(made) == 2:          # 1 = the key check before the runs
            def broken(prompt):
                raise ValueError("boom")
            return broken
        return dry_run_llm()
    r = runner(folder, factory)
    assert r.run(runs=1, workers=1)
    leg = [x for x in table(r) if x["method"] == "leg"]
    assert [(x["alpha"], x["attempt"], x["status"]) for x in leg] == [("0.0", "1", "failed"), ("0.0", "2", "ok"), ("0.5", "1", "ok")]
    assert "boom" in leg[0]["error"] and leg[0]["covered_pct"] == ""
    s = next(x for x in table(r, "summary") if x["method"] == "leg" and x["alpha"] == "0.0")
    assert (s["ok"], s["failed"]) == ("1", "1") and float(s["covered_pct_mean"]) == float(leg[1]["covered_pct"])


def test_bad_key_stops_everything_without_rows(folder):
    def factory():
        def llm(prompt):
            raise http_error(401)
        return llm
    r = runner(folder, factory)
    assert not r.run(workers=2)
    assert "401" in r.error and not [x for x in table(r) if x["method"] == "leg"]


def test_missing_key_is_reported_before_any_run(folder):
    def factory():
        raise RuntimeError("needs the Claude API key")
    with pytest.raises(RuntimeError, match="API key"):
        runner(folder, factory).run()


def test_busy_server_is_waited_for():
    answers = [http_error(529), requests.ConnectionError(), ({"a": 1}, {})]
    slept = []

    def llm(prompt):
        x = answers.pop(0)
        if isinstance(x, Exception):
            raise x
        return x
    t = ex.Timed(llm, sleep=slept.append)
    assert t("p") == ({"a": 1}, {}) and slept == [2, 5] and t.waited == 7


def test_settings_cannot_change_under_saved_results(folder):
    runner(folder)
    p = folder / "experiment.json"
    e = json.loads(p.read_text())
    e["leg"]["rounds"] = 3
    p.write_text(json.dumps(e))
    with pytest.raises(ValueError, match="other settings"):
        runner(folder)


def test_scoring_must_match_the_advice(folder):
    (folder / "advice.txt").write_text("Something else\n")
    with pytest.raises(ValueError, match="other advice"):
        runner(folder)


def test_invalid_runs_stay_out_of_the_mean():
    base = {"method": "leg", "b": 1, "alpha": 0, "status": "ok", "advice": 1.0, "seconds": 1.0}
    s = ex.summarize([base | {"valid": True, "covered_pct": 10.0}, base | {"valid": False, "covered_pct": 90.0}])[0]
    assert s["covered_pct_mean"] == 10.0 and s["ok"] == 1 and s["invalid"] == 1 and s["covered_pct_sd"] is None


def test_proportional_split(folder):
    r = runner(folder)
    need = {d["name"]: d["population"] - d["covered_before"] for d in r.builder.plan([], 7)["districts"]}
    got = ex.proportional(r.builder, 7)
    assert sum(got.values()) == 7 and all(abs(got[k] - 7 * need[k] / sum(need.values())) < 1 for k in need)


def test_cli_and_figures(folder, capsys, monkeypatch):
    pytest.importorskip("matplotlib")
    monkeypatch.chdir(folder.parent)
    assert main(["run", str(folder), "--dry-run", "--runs", "1"]) == 0
    assert "proportional" in capsys.readouterr().out
    assert sorted(p.name for p in Path("results/t-dry-run/figures").iterdir()) == ["fig1_tradeoff.png", "fig2_rounds.png", "fig3_advice.png"]
    assert main(["figures", "results/t-dry-run"]) == 0
