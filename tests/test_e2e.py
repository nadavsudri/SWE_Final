"""End to end on small REAL areas (tests/e2e_data): fetched files -> preprocessing -> advice -> planning loop,
through the same HTTP API the UI uses. No network, no cost: only the Claude server is replaced, at the
HTTP level, so our own client, prompts and parsing all run.

Results are checked against `Oracle`, a plain-Python recount from the CSV files that shares no code with
leg.algo, and against what preprocessing found for the same districts in the full-size area.
"""
import csv
import gzip
import json
import math
import re
import shutil
import time
from pathlib import Path

import pytest
import responses
from fastapi.testclient import TestClient
from shapely import union_all
from shapely.geometry import Point, shape

from leg.algo import Instance, check, coverage, greedy, guided_greedy, ilp, random_sites
from leg.api import create_app
from leg.api.settings import Settings
from leg.llm import claude
from leg.loop.__main__ import dry_run_llm

DATA = Path(__file__).parent / "e2e_data"
EXPECTED = json.loads((DATA / "expected.json").read_text())
SCORING = json.loads((DATA / "claude_scoring_reply.json").read_text())
RAW_AREAS = [a for a in EXPECTED if a != "egypt"]     # egypt starts from prepared files
BUDGET, ROUNDS, MAX_MOVES = 8, 3, 2
real_load_api_key = claude.load_api_key               # conftest disables it for offline tests


def read_csv(path):
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


class Oracle:
    """Coverage recounted from the files with dicts and sets only."""

    def __init__(self, run: Path):
        rows = read_csv(run / "population.csv")
        self.pop = {int(r["cell"]): float(r["population"]) for r in rows}
        self.district = {int(r["cell"]): " ".join(r["ADM3"].split()) for r in rows}
        self.reach = {c: {c} for c in self.pop}
        for r in read_csv(run / "pairwise_costs.csv"):
            i, j = int(r["cell_i"]), int(r["cell_j"])
            if float(r["distance"]) <= 120:
                self.reach[i].add(j)
                self.reach[j].add(i)
        self.existing = [int(r["cell"]) for r in read_csv(run / "existing.csv")]
        self.covered = set().union(*(self.reach[c] for c in self.existing)) if self.existing else set()

    def newly_covered(self, sites):
        cells = set().union(*(self.reach[c] for c in sites)) - self.covered
        return sum(self.pop[c] for c in cells)


class FakeClaude:
    """Answers api.anthropic.com. The first plan breaks the budget, like real models sometimes do."""

    def __init__(self):
        self.requests, self.plans, self.rule = [], 0, dry_run_llm()

    def __call__(self, request):
        body = json.loads(request.body)
        prompt = body["messages"][0]["content"]
        self.requests.append((request.headers["x-api-key"], body["model"], prompt))
        if prompt.startswith("You help plan"):
            answer = SCORING
        elif prompt.startswith("You are reviewing"):
            answer = {"feedback": "Keep moving facilities to the districts with the most people waiting."}
        else:
            self.plans += 1
            answer = self.rule(prompt)[0]
            if self.plans == 1:
                answer = answer | {next(iter(answer)): 99}
        text = "Here it is:\n```json\n" + json.dumps(answer, ensure_ascii=False) + "\n```"
        return 200, {}, json.dumps({"model": body["model"], "stop_reason": "end_turn",
                                    "content": [{"type": "text", "text": text}],
                                    "usage": {"input_tokens": 1000, "output_tokens": 100}})


def wait(client, url, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        v = client.get(url).json()
        if not v["running"] and v["status"] in ("done", "failed"):
            assert v["status"] == "done", v["error"]
            return v
        time.sleep(0.05)
    raise AssertionError(f"{url} did not finish")


@pytest.fixture(scope="module", params=list(EXPECTED))
def e2e(request, tmp_path_factory):
    """One full run per area; the tests below look at it from different sides."""
    name, exp = request.param, EXPECTED[request.param]
    tmp = tmp_path_factory.mktemp(name)
    root = tmp / "raw"
    fake = FakeClaude()
    with pytest.MonkeyPatch.context() as mp, responses.RequestsMock(assert_all_requests_are_fired=False) as http:
        mp.setattr(claude, "load_api_key", real_load_api_key)
        mp.setenv("ANTHROPIC_API_KEY", "test-key")
        http.add_callback(responses.POST, claude.API_URL, callback=fake)   # any other request fails the test
        client = TestClient(create_app(Settings(root=root, env_file=tmp / "none.env")))
        if name == "egypt":
            root.mkdir()
            run = tmp / "processed" / exp["area_id"] / "prepared"
            run.mkdir(parents=True)
            for gz in (DATA / "prepared" / "egypt").glob("*.gz"):
                (run / gz.stem).write_bytes(gzip.decompress(gz.read_bytes()))
        else:
            shutil.copytree(DATA / "raw", root)
            job = client.post("/api/prep", json={"area_id": exp["area_id"]}).json()
            prep = wait(client, f"/api/prep/{job['job_id']}")
            run = tmp / "processed" / exp["area_id"] / prep["output"]["run_id"]
        ids = {"area_id": exp["area_id"], "run_id": run.name}
        text = "\n".join(i["advice"] for i in SCORING["items"])
        job = client.post("/api/advice", json=ids | {"filename": "advice.txt", "text": text, "budget": BUDGET}).json()
        advice = wait(client, f"/api/advice/jobs/{job['job_id']}")["result"]
        settings = {"budget": BUDGET, "rounds": ROUNDS, "alpha": 0.25, "beta": 1, "max_moves": MAX_MOVES}
        job = client.post("/api/loop", json=ids | {"advice_key": advice["key"], "settings": settings}).json()
        plan = wait(client, f"/api/loop/jobs/{job['job_id']}")["run"]
        saved = client.get(f"/api/loop/runs/{plan['area_id']}/{plan['run_id']}").json()
    inst = Instance.load(run)
    return {"name": name, "exp": exp, "run": run, "oracle": Oracle(run), "inst": inst,
            "best": ilp(inst, BUDGET, time_limit=60, warm_start=greedy(inst, BUDGET).sites),
            "advice": advice, "plan": plan, "saved": saved, "claude": fake}


def raw_only(e2e):
    if e2e["name"] not in RAW_AREAS:
        pytest.skip("starts from prepared files")


# ---------------------------------------------------------------- preprocessing
def test_districts_match_the_full_size_area(e2e):
    """Same people and cells per district as the separate run on the whole area."""
    got = {" ".join(r["ADM3"].split()): (round(float(r["population"])), int(r["cells"]))
           for r in read_csv(e2e["run"] / "districts.csv")}
    assert got == {k: (v["population"], v["cells"]) for k, v in e2e["exp"]["districts"].items()}


def test_cells_are_inside_their_districts(e2e):
    raw_only(e2e)
    f = next((DATA / "raw" / e2e["exp"]["area_id"] / "boundaries").glob("*/districts.geojson"))
    shapes = {" ".join(x["properties"]["name"].split()): shape(x["geometry"]) for x in json.loads(f.read_text())["features"]}
    for r in read_csv(e2e["run"] / "population.csv"):
        assert shapes[" ".join(r["ADM3"].split())].covers(Point(float(r["lon"]), float(r["lat"])))


def test_coverage_today_matches_the_recount(e2e):
    raw_only(e2e)           # egypt's numbers also count facilities just outside the cut
    o = e2e["oracle"]
    for r in read_csv(e2e["run"] / "districts.csv"):
        want = sum(p for c, p in o.pop.items() if o.district[c] == " ".join(r["ADM3"].split()) and c in o.covered)
        assert float(r["covered_population"]) == pytest.approx(want, abs=1)


def test_existing_facilities_per_district_are_all_counted(e2e):
    """Facilities, not cells that have one (Sana'a's Old City: many facilities in 2 cells)."""
    raw_only(e2e)           # egypt's prepared file predates the fix
    o = e2e["oracle"]
    got = {" ".join(r["ADM3"].split()): int(r["existing_facilities"]) for r in read_csv(e2e["run"] / "districts.csv")}
    assert got == {d: sum(o.district[c] == d for c in o.existing) for d in got}
    if e2e["name"] == "sanaa":
        assert got["Old City"] > e2e["exp"]["districts"]["Old City"]["cells"]


# ---------------------------------------------------------------- placement methods
def test_methods_are_valid_and_ordered(e2e):
    inst, o = e2e["inst"], e2e["oracle"]
    ids = inst.meta["cell_ids"]
    g = greedy(inst, BUDGET)
    best = e2e["best"]
    rnd = [random_sites(inst, BUDGET, seed) for seed in range(5)]
    assert best.optimal
    for sites in (g.sites, best.sites, *rnd):
        assert check(inst, sites, BUDGET, opt=best.value).ok
        assert coverage(inst, sites) == pytest.approx(o.newly_covered([ids[c] for c in sites]))
    assert (1 - 1 / math.e) * best.value <= g.value <= best.value + 1e-6
    assert max(coverage(inst, s) for s in rnd) < g.value


@pytest.mark.parametrize("alpha,beta", [(0, 1), (0.5, 1), (1, 0.5)])
def test_guided_greedy_keeps_the_papers_guarantee(e2e, alpha, beta):
    """Even when every facility is asked for in the district with the least to gain."""
    inst = e2e["inst"]
    worst = min(inst.districts(), key=lambda d: inst.weight[inst.district == d].sum())
    opt = e2e["best"].value
    r = guided_greedy(inst, BUDGET, {int(worst): BUDGET}, alpha, beta)
    rep = check(inst, r.sites, BUDGET, alpha, beta, opt=opt)
    assert rep.ok, rep.errors


# ---------------------------------------------------------------- advice and loop
def test_advice_is_scored(e2e):
    used = [i["used"] for i in e2e["advice"]["items"]]
    assert used == [i["measurable"] for i in SCORING["items"]] and used.count(False) == 1   # roads: not in the data


def test_every_round_is_valid(e2e):
    rounds, o = e2e["plan"]["rounds"], e2e["oracle"]
    assert [r["round"] for r in rounds] == list(range(ROUNDS + 1))
    for r in rounds:
        cells = [s["cell"] for s in r["sites"]]
        assert len(cells) == len(set(cells)) == BUDGET and set(cells) <= set(o.pop)
        assert r["coverage"] == pytest.approx(o.newly_covered(cells))
        by_district = {k: 0 for k in e2e["exp"]["districts"]}
        for c in cells:
            by_district[o.district[c]] += 1
        assert r["placed"] == by_district
        scores = [s for s in r["scores"] if s is not None]
        assert len(scores) == 5 and all(0 <= s <= 1 for s in scores)
        assert r["alignment"] == pytest.approx(sum(scores) / 5, abs=1e-4)   # saved rounded
    for prev, r in zip(rounds, rounds[1:]):
        assert sum(r["asked"].values()) == BUDGET and r["repairs"] == []
        assert 1 <= sum(max(0, n - prev["placed"][k]) for k, n in r["asked"].items()) <= MAX_MOVES


def test_round_zero_is_greedy(e2e):
    ids = e2e["inst"].meta["cell_ids"]
    assert [s["cell"] for s in e2e["plan"]["rounds"][0]["sites"]] == [ids[c] for c in greedy(e2e["inst"], BUDGET).sites]


def test_bad_answer_is_sent_back_and_recorded(e2e):
    first = e2e["plan"]["rounds"][1]["attempts"]
    assert len(first) == 2 and first[0]["errors"] and first[1]["errors"] == []
    assert e2e["plan"]["summary"]["retried_rounds"] == [1]


def test_claude_got_the_real_inputs(e2e):
    calls = e2e["claude"].requests
    assert {k for k, _, _ in calls} == {"test-key"}
    # advice once, 3 plans + 1 retry, 2 reviews (none after the last round)
    assert len(calls) == 1 + 4 + 2 and e2e["plan"]["summary"]["llm_calls"] == 6
    planner = next(p for _, _, p in calls if p.startswith("You are planning"))
    for name, d in e2e["exp"]["districts"].items():
        row = re.search(rf"^{re.escape(name)} \| ([\d,]+) \|", planner, re.M)
        assert row and abs(int(row[1].replace(",", "")) - d["population"]) <= 1, name    # rounding
    for i in SCORING["items"]:
        assert i["advice"] in planner


def test_result_has_map_pins_and_is_saved(e2e):
    plan = e2e["plan"]
    assert plan["final"]["round"] == ROUNDS          # final = "last", as in the paper
    assert e2e["saved"]["final"] == plan["final"] and plan["final"]["sites"] == plan["rounds"][-1]["sites"]
    pos = {int(r["cell"]): (float(r["lat"]), float(r["lon"])) for r in read_csv(e2e["run"] / "population.csv")}
    assert all((s["lat"], s["lon"]) == pos[s["cell"]] for s in plan["final"]["sites"])
    if e2e["name"] in RAW_AREAS:
        f = next((DATA / "raw" / e2e["exp"]["area_id"] / "boundaries").glob("*/districts.geojson"))
        area = union_all([shape(x["geometry"]) for x in json.loads(f.read_text())["features"]])
        assert all(area.covers(Point(s["lon"], s["lat"])) for s in plan["final"]["sites"])
