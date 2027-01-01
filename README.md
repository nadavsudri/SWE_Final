# LEG Facility Location — course project

Implementation of the LEG framework (Trabelsi et al., *Health Facility Location in Ethiopia:
Leveraging LLMs to Integrate Expert Knowledge into Algorithmic Planning*, AAMAS 2026) on new data.

**Team:** _add names_

## Setup
```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
```
Python ≥ 3.10.

## Data fetching (`src/leg/data`)

Input is a **country** (ISO3) plus an **area** inside it: a bounding box, or a GeoJSON polygon
(what the future map UI will send).

| Source | What | From | Output file | TTL |
|---|---|---|---|---|
| `worldpop` | people per ~100 m cell | WorldPop Global2 (R2025A, constrained) | `population.tif` | 180 d |
| `boundaries` | districts (level per country profile) | geoBoundaries API or OSM | `districts.geojson` (+ one file per level) | 365 d |
| `osm_facilities` | existing hospitals/clinics/doctors | OpenStreetMap (Overpass) | `facilities.geojson` | 30 d |
| `osm_roads` | road & path network | OpenStreetMap (Overpass) | `roads.geojson` | 60 d |
| `gtfs` | bus/train schedules | Mobility Database catalog | `gtfs_<id>.zip`, `feeds.json` | 14 d |
| `friction` | walking minutes per metre (~1 km) | Malaria Atlas Project WCS (2020 walking-only surface) | `friction.tif` | 365 d |

Roads are queried in 0.5° tiles; a tile that times out is split in four (twice at most), so large areas don't time out as one query.

```bash
# fetch everything for an area
python -m leg.data fetch --name negev --iso3 ISR --bbox 34.25,30.5,35.45,31.6

# polygon instead of bbox, only some sources, another year
python -m leg.data fetch --name galilee --iso3 ISR --geojson galilee.geojson --sources worldpop,boundaries --year 2025

# list cached snapshots
python -m leg.data list --name negev --iso3 ISR --bbox 34.25,30.5,35.45,31.6
```

From Python:
```python
from leg.data import Area, fetch_all
area = Area.from_bbox("negev", "ISR", 34.25, 30.5, 35.45, 31.6)
results = fetch_all(area)                         # {source: Snapshot | Exception}
results = fetch_all(area, pinned={"worldpop": "2026-11-11T163000Z"})  # exact snapshot
```

### Country profile (LLM)
Before fetching, an LLM decides per country:
- which admin units are the **districts** (e.g. Israel → OSM municipalities, `admin_level=8`;
  sub-Saharan Africa → geoBoundaries districts), and
- which OSM tags count as an **existing facility** (Israel → hospitals + emergency only;
  Africa → all healthcare).

Put your key in `.env` (`ANTHROPIC_API_KEY=...`). Without a key it prints
`no llm key - using default values` and uses geoBoundaries ADM1/ADM2 + all healthcare tags.
The answer is validated (allowed keys/levels only) and cached in `data/raw/_profiles/<ISO3>.json`,
so each country is asked once; `--refresh-profile` asks again. `boundaries` always writes
`districts.geojson` (the finest level) with the same properties for every provider.

### Cache layout
```
data/raw/<area_id>/<source>/<snapshot_id>/   files + manifest.json
data/raw/_downloads/                         shared country-wide downloads (keyed by URL)
```
- A snapshot is reused while younger than the source's TTL **and** made with the same params;
  otherwise a new one is fetched. Old snapshots are never overwritten.
- `--refresh` forces new snapshots.
- **Experiments must pin snapshot ids**, so results don't change when data is refreshed.
- `manifest.json` records the area, URLs, params, fetch time and a sha256 for every file.
- A failed fetch leaves no snapshot behind; failures are reported per source, never hidden.

## Preprocessing (`src/leg/prep`)

Turns an area's cached snapshots into the **paper's own file format** (the code of Choo et al. 2026,
github.com/yohayt/OHCE, which LEG reuses), so the algorithms run unchanged on our data and on theirs.
Needs `worldpop`, `boundaries` and `friction` (Malaria Atlas walking friction) for the area.
```bash
python -m leg.data fetch --name wollo --iso3 ETH --bbox 38.6,9.7,40.6,11.7   # prints "-> area <id>"
python -m leg.prep --area-id <id>                    # options: --years 2026,2027  --max-minutes 120
# pin inputs for experiments:  --snapshot worldpop=2026-11-12T074642Z
```
Output in `data/processed/<area_id>/<run_id>/`:

| File | Same as the paper? | Content |
|---|---|---|
| `population.csv` | yes | `cell, lat, lon, ADM1, ADM2, ADM3, population, year`: populated cells (≥ 10 people) |
| `pairwise_costs.csv` | yes | `cell_i, cell_j, lat/lon, ADM1-3 of both, distance`: walking minutes, cells ≤ 10 apart, i < j |
| `existing.csv` | ours | `cell, lat, lon, source, name, type, snapped_km`: real facilities in their (nearest populated) cell; pharmacies, dentists and laboratories are left out |
| `districts.csv` | ours | per district: population, population within 120 min of a facility, cells, facilities, fully_inside |
| `meta.json` | ours | input snapshot ids, settings, grid, totals, time per stage |

- Grid: the friction map's ~0.93 km pixels, as in the paper. `cell` = global row × 43200 + column, so ids are stable.
- `ADM3` = the planning district (the level the rule chose); `ADM2`/`ADM1` = the two coarser levels (country code when unknown).
- Walking minutes: least-cost path over friction (minutes per metre) × metres. The paper's code passes
  1/friction to the path search; we follow the paper's text (a two-hour walk) instead.
- `pairwise_costs.csv` keeps pairs up to `--keep-minutes` (default = the 120-minute cutoff) to keep the file small.

The algorithms load either format: `Instance.load(<run folder>)`, or the paper's files with
`python -m leg.algo --population population_1.csv --pairwise pairwise_costs_1.csv --b 10`.

## Area mode: whole districts (default) or free polygon

The paper plans over whole administrative districts (every cell in exactly one district; advice
names districts). So by default the drawn area is **snapped**: it becomes the union of the
districts with at least 50% of their area inside the drawing (`--min-share`). Districts can be
added or removed by `unit_id` (`--include`, `--exclude`). `data/raw/<area_id>/area.json` records
the drawing, the rule and each district's choice.

**District level (rule, no LLM).** For each geoBoundaries level ADM1-ADM5 the fetcher counts the
districts the area would use (snap: >= 50% inside; free: all touched) and picks the finest level
with 10-100 of them; the five levels are downloaded in parallel. If geoBoundaries is too coarse
(e.g. Israel), OSM admin levels 5-8 are tried the same way, one query at a time, stopping once a level
has more than 100 districts (finer levels only split them further). If nothing is in range, the closest level is used with a warning. `--level ADM3` (or an
OSM number) overrides the rule. The counts and the choice are saved in `area.json`. This follows the
paper's data: its districts are Ethiopian woredas (ADM3), several dozen per region. The LLM profile
now only decides which facilities count as existing.

`--mode free` keeps the drawing as is. Districts get `fully_inside`, and expert advice is then taken
into account only for districts the polygon covers completely.

```bash
python -m leg.data fetch --name wollo --iso3 ETH --bbox 38.6,9.7,40.6,11.7              # snap (default)
python -m leg.data fetch --name wollo --iso3 ETH --bbox 38.6,9.7,40.6,11.7 --mode free
```

## Public health facilities in sub-Saharan Africa (`public_facilities` source)

OpenStreetMap has very few health facilities in much of Africa (one facility for ~2 million
people in a test area in Ethiopia). For sub-Saharan countries the `public_facilities` source reads
the geocoded inventory of 98,745 public facilities by Maina et al. (2019), *Scientific Data* 6:134.
The file is downloaded automatically from HDX the first time a sub-Saharan area needs it
and kept as `data/raw/_manual/ssa_public_health_facilities.xlsx` for every later area. A copy saved
there by hand (`.xlsx` or `.csv`) is used as is.
Outside sub-Saharan Africa the source returns no facilities and says why; inside it, a failed download
is an error that says where to get the file by hand. Preprocessing merges these facilities with the OSM ones.

## Expert advice (`src/leg/advice`)

The advice is a file given at the start of a run: one advice per line, free text, any language
(`#` lines are comments), or a JSON list of strings. As in the paper, an LLM reads it and writes one
scoring function per advice, `score(plan) -> 0..1`, **once per advice file**; fully automatic:
```bash
python -m leg.advice prepare advice.txt --prep data/processed/<area>/<run>   # needs ANTHROPIC_API_KEY in .env
python -m leg.advice show advice.txt        # how each advice is measured: interpretation, checks, examples, code
python -m leg.advice recheck advice.txt     # run the checks again on the saved code (no LLM call)
python -m leg.advice approve advice.txt     # optional: record that a person read it and agrees
```
- Each function gets a plan record per district: population, coverage before/after (people within a
  two-hour walk), existing and new facilities, cells, `fully_inside` (see `advice/plan.py`).
- Checks: the code passes an allow-list sandbox (plain Python + `math`, no imports, files, network or
  while loops), then runs in a separate process with a 10 s limit on five real sample plans of the
  area: a number in 0-1, the same number twice, and (warning) not the same number for every plan.
- Functions that pass are used at once. An advice that fails a check, or needs data the plan
  doesn't have (roads, terrain...), is not scored; the planner still reads it. Alignment of a plan =
  mean over the scored advice.
- In the UI (after preprocessing): upload the .txt, follow the progress, see how each advice will be
  measured, rephrase if needed. API: `POST /api/advice`, `GET /api/advice/jobs/{id}`,
  `GET /api/advice[/{key}]`, `POST /api/advice/{key}/approve|recheck` (`src/leg/api/advice.py`).
- Saved in `data/advice/<file>_<hash>/` (`scoring.json` + `review.md`); editing the file = new functions.

## Planning loop, Algorithm 1 (`src/leg/loop`)

The LLM splits the budget between districts, GuidedGreedy places the facilities, and the LLM gets
feedback and revises, round after round (paper, Algorithm 1). Round 0 is plain greedy.
```bash
python -m leg.loop run --prep data/processed/<area>/<run> --advice advice/example.txt --b 10 --dry-run   # free check
python -m leg.loop run --prep data/processed/<area>/<run> --advice advice/example.txt --b 10 \
    --rounds 10 --feedback verbal --window 1 --max-moves 2 --alpha 0.5 --beta 1 --final last
python -m leg.loop show data/runs/<area>/<time>
```
| Option | Default | Meaning |
|---|---|---|
| `--rounds` | 10 | planning rounds after greedy |
| `--feedback` | verbal | verbal: a second LLM call reviews the plans (paper); numeric: code reports coverage and every advice score (our definition of the paper's numeric variant) |
| `--window` | 1 | earlier rounds compared in the feedback (paper: 1; 3 gave no gain) |
| `--max-moves` | 2 | facilities that may change district per round; the paper's rule is "move either one or two units" (at least 1 is always required); 0 = no upper limit |
| `--alpha`, `--beta` | 0.5, 1 | GuidedGreedy balance; GuidedGreedy is used for every beta, unless `--greedy-minimum` |
| `--greedy-minimum` | off | the paper's Remark 2, for beta = 1: the districts of greedy's first ceil(alpha*b) sites are a minimum for the planner and GuidedGreedy is skipped |
| `--final` | last | last round (paper) or best round by (advice score, coverage) |
| `--patience` | 0 | stop after N rounds without improvement; 0 = run every round |
| `--model` | claude-haiku-5-5 | planner and reviewer model |

- As in the paper, the planner sees the current allocation h(S_i) (new facilities actually placed per
  district), the previous allocation, population, coverage and existing facilities per district, the
  advice and the feedback, and answers with the allocation dictionary only.
- The reflection (verbal) gets the allocation difference and coverage difference vs the earlier round(s).
- Every allocation is checked (every district, whole numbers, sum = budget, 1 to max-moves moves from the
  current allocation). An invalid one is sent back with the reason (2 retries), then repaired by a fixed
  rule; if no valid move remains the allocation stays the same that round. All of it is logged.
- When GuidedGreedy places differently from the request, both are saved (`allocation`, `placed`).
- Every round also saves the exact prompts sent (`prompts.planner`, `prompts.review`) and the grid cell
  ids of the sites, so a run can be inspected step by step and drawn on a map.

API for the UI (`src/leg/api/loop.py`), one run at a time:
`GET /api/loop/options` (settings, defaults, ranges, the paper's values),
`POST /api/loop` `{area_id, run_id, advice_key, settings}`, `GET /api/loop/jobs/{id}` (round i of n and the
rounds finished so far), `GET /api/loop/runs[?area_id=&prep_run=]`, `GET /api/loop/runs/{area}/{run}`
(final sites with lat/lon for the map, greedy sites, existing facilities, every round in detail).
Model `dry-run` is a free rule-based stand-in for testing the screen.
- Advice scores are computed every round for the results; with verbal feedback the planner never sees them.
- Saved in `data/runs/<area>/<time>/`: `config.json`, `rounds.jsonl` (prompt answers, allocation, sites,
  coverage, scores, feedback, tokens per round), `result.json` (final plan, greedy baseline, cost estimate).

## Placement algorithms (`src/leg/algo`)

| | What | From |
|---|---|---|
| `coverage` | f(S): people newly covered by the sites (already covered cells count 0) | paper, Eq. 1 |
| `greedy` | take the cell with the largest marginal gain, b times | Nemhauser et al. 1978 |
| `guided_greedy` | GuidedGreedy with a district allocation, alpha and beta; f(S) >= (1 - e^(-alpha*beta)) OPT | paper, Algorithm 2 |
| `ilp` | exact maximum coverage (MCLP) with HiGHS, time limit, greedy warm start | baseline |
| `random_sites` | seeded random placement | baseline |
| `check` | b sites, all candidates, no duplicates, coverage guarantee when OPT is known | validation |

```bash
python -m leg.algo data/processed/<area_id>/<run_id> --b 20
python -m leg.algo <prep_dir> --b 20 --allocation "1:4,2:6,4:8,5:2" --alpha 0.5 --beta 0.8 --out result.json
```
Notes:
- GuidedGreedy follows the paper's pseudocode (line 8, `|S| > ceil(alpha*b)`): the first
  ceil(alpha*b) + 1 picks are checked against beta, so even alpha = 0 checks the first pick;
  `protected_picks()` documents this.
- Ties go to the lowest cell id, so runs are deterministic.
- When the ILP hits its time limit it reports the best solution found (never worse than greedy,
  thanks to the warm start) and an upper bound. At 1 km cells an area of ~12,000 km2 is too big
  to solve in 2 minutes; at 2 km cells it is solved to optimality in ~5 s.

## Experiments (`src/leg/experiments`)

LEG against greedy, the ILP optimum, random placement and **proportional** (no LLM: facilities per district
in proportion to the people not yet within reach, placed by the same GuidedGreedy).
```bash
pip install -e ".[experiments]"                              # matplotlib, for the figures
python -m leg.experiments run experiments/bale --dry-run     # free check, goes to results/bale-dry-run
python -m leg.experiments run experiments/bale --runs 1      # one paid run per configuration first
python -m leg.experiments run experiments/bale               # all 30 runs; finished ones are kept
python -m leg.experiments figures results/bale               # tables and figures again, free
```
- `experiments/bale/` holds everything a repeat needs: settings (`experiment.json`), the advice, the frozen
  scoring functions (`scoring.json`) and the input snapshots (`raw/`, 4 MB).
- Output in `results/bale/`: `runs.csv` (one row per run, failures included), `summary.csv` (mean and
  standard deviation), `rounds.csv`, `advice.csv`, `figures/`, `experiment.json` (settings, code version,
  packages) and `logs/` (every prompt and answer).
- Every LEG round is checked against the constraints. Failed runs are recorded and replaced; failed and
  invalid runs never enter a mean. Random placement has saved seeds; the Claude API has no seed, so LEG
  numbers will differ slightly when repeated.
- `seconds` is planning time: reading the input and waiting for a busy server are left out.

## Fetcher UI (`ui/` + `src/leg/api`)

One screen to set every input of `fetch_all`, see what the cache will do, run it and inspect the result.

```bash
./start.sh            # builds the UI if needed, then serves UI + API on http://127.0.0.1:8000
```

Needs Python ≥ 3.10 and Node ≥ 18. The first run installs `.[ui]` and `ui/node_modules`.
For UI development run `python -m leg.api` and `npm --prefix ui run dev` (Vite proxies `/api`).

- `src/leg/api/` is a thin FastAPI layer over `leg.data` (no changes to `leg.data`/`leg.prep`).
  Each source is fetched with its own `fetch_all(..., sources=[one])` call in a background job, so
  every source reports its own status and can be retried alone. Cached and pinned sources run first.
- Size limits are constants in `src/leg/api/settings.py` (warn 20,000 km², block 100,000 km²;
  env `LEG_WARN_KM2` / `LEG_MAX_KM2`). The country check uses the geoBoundaries ADM0 outline,
  downloaded once into `data/raw/_downloads`.
- The LLM key is never sent to the browser: the API only reports whether one is set.
- The basemap is bundled (Natural Earth countries, `ui/public/countries.geojson`), so the map works
  offline. The font (Archivo) is self-hosted in `ui/public/fonts`.
- UX docs, wireframes and screenshots of every state: `docs/ux/fetcher/`.

## Tests
```bash
pytest                       # everything offline, no API key needed (about 2 minutes)
pytest tests/test_e2e.py     # end to end only: five small real areas
pytest -m live               # real servers: data sources near Be'er Sheva and one tiny Claude call
```
`tests/test_e2e.py` runs the whole pipeline through the HTTP API on real data cut from five areas (Bale,
Tigray and Wollo in Ethiopia, Sana'a in Yemen, Minya/Asyut in Egypt): preprocessing, advice, planning
loop. Only the Claude server is replaced. Coverage is recounted by separate plain-Python code. The Egypt
area starts from prepared files. Data and the script that cut it: `tests/e2e_data/`.

Small example on that data, without a key or downloads:
```bash
python -m leg.prep --root tests/e2e_data/raw --area-id eth_e2e-wollo --out data/processed   # prints "Wrote <folder>"
python -m leg.algo <folder> --b 8          # expected: every method "ok"; greedy below the ILP optimum
```
