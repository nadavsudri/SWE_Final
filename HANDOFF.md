# Handoff: LEG Fetcher UI (resume here)

Written 2026-11-29 at the end of a long Claude Code session. A new session should read this whole file first, then follow **§1 Boot sequence**. Everything the previous session knew that is not in the code or git history is written down here.

---

## 0 · Where things stand (one paragraph)

The UI for the LEG data fetcher is built, working and committed (latest commit on `master`: `cf981ee Ui upadted - collapeses the right hand side windows to save space`, pushed to `origin` = https://github.com/nadavsudri/SWE_Final.git). That includes the most recent request: (1) collapsible result panels in the right column and (2) the numbered, filterable advice list built for long lists. **Nothing from the last request is pending.** Last verification: `npm run build` ok, `pytest` 168 passed / 9 deselected, impeccable detector 0 findings, Playwright walk-throughs with no page errors. Wait for the user's next request.

The working tree has **uncommitted changes that are NOT from the UI session**: `README.md`, `src/leg/llm/claude.py`, new `src/leg/loop/` (allocation.py, prompts.py), `tests/test_loop.py`, `data/runs/`. These come from the user or a teammate (an algorithm/"loop" step). Don't touch, revert or commit them unless asked.

---

## 1 · Boot sequence for the new session

1. Read this file, then `PRODUCT.md` and `DESIGN.md` (repo root).
2. Load the skills (Skill tool):
   - **`impeccable`** (project skill at `.claude/skills/impeccable/`). Run its setup once:
     `.claude/skills/impeccable/scripts/impeccable context --target ui/index.html`
     For any UI edit, read `.claude/skills/impeccable/reference/craft-floor.md` immediately before editing. Surface brief: `.impeccable/surfaces/ui-index-html.md` (mode: **Operate**).
   - The **Intent** plugin skills (`intent:journey`, `intent:wireframe`, `intent:fortify`, `intent:include`) were used for Phase 1 UX. Load them only when a request is UX/flow planning ("show me the screen changes first"). They are installed from the marketplace `ghaida/intent`.
3. Check the app is running: `curl -s localhost:8000/api/config`. If it isn't, run `./start.sh` from the repo root in the background (it builds `ui/dist` when stale and serves on :8000).
4. Check the Python env: `.venv/bin/python -m pytest -q -p no:warnings` (needs `PYTHONPATH=src`; deps via `pip install -e ".[ui,dev]"`).

---

## 2 · Rules the user set (verbatim where quoted)

- "Never read, print or commit .env." "data/ stays out of git."
- "Don't change src/leg/data, src/leg/prep or src/leg/algo; add what you need in src/leg/api and ui/."
- For the latest steps: "Backend is done; don't change Python." / "no backend changes". Treat **UI-only** as the default unless the user asks for API work.
- LLM key: "The API returns a boolean only. Never send, log or display the key."
- "you are responsible only for ui, not for the algorithm". Algorithm/planning screens are out of scope unless asked.
- "Surgical changes, no rewrites, no unrequested features."
- When a brief says "show me the endpoint list / screen changes first, wait for my OK", stop and wait for OK.
- Commit/push only when the user asks. (The user commits themselves; recent commits are theirs.)
- Data-layer bugs: report them, don't fix them (e.g. SnapshotCache 1-second id collision; Overpass 502 on OSM level 8 for the Negev).

---

## 3 · Product & stack

- **What:** a local web UI for the LEG data fetcher (Python package `leg`, `src/leg/data`). Users are the team plus course staff. Flow: draw/upload an area → district level → choose sources → fetch → preprocess → expert advice → (planning: not built, out of scope).
- **Backend:** FastAPI thin layer in `src/leg/api/` (no business logic; wraps `leg.data`, `leg.prep`, advice). Background threads plus polling.
- **Frontend:** `ui/`, Vite 5.4.21 + TypeScript 5.6.3 (Node 18), **no framework**. maplibre-gl 5.24.1, terra-draw 1.40.0 + terra-draw-maplibre-gl-adapter 1.5.0. Self-hosted Archivo font. Bundled basemap `ui/public/countries.geojson` (Natural Earth 50m). Optional street map: OpenFreeMap Positron.
- **Run:** `./start.sh` → `PYTHONPATH=src .venv/bin/python -m leg.api` serves `ui/dist` and `/api` on :8000. Dev: `cd ui && npm run dev`. Build: `cd ui && npm run build` (runs `tsc --noEmit` first).
- `pyproject.toml` extras: `ui = ["fastapi>=0.110","uvicorn>=0.29"]`; dev adds httpx.

---

## 4 · Backend map (`src/leg/api/`)

| File | Role |
|---|---|
| `__init__.py` | FastAPI app and all endpoints (below) |
| `settings.py` | `Settings` (root `data/raw`, processed root, advice root `data/advice`, WARN_KM2 20k / MAX_KM2 100k, env overrides `LEG_*`) |
| `areas.py` | `parse_area`, `CountryBorders` (geoBoundaries ADM0 via `http.download` into `_downloads`), `check_area`, `saved_areas` (reads `area.json`) |
| `modes.py` | Area modes: `AreaModeIn` (snap/free, min_share, include/exclude), `preview` (wraps `leg.data.snap`), `read_record`, `restore_fields` |
| `levels.py` | `LevelManager`: `choose_level` as a background job; reports `in_progress` and `probed` (state/touched/usable/seconds) |
| `jobs.py` | Fetch `JobManager`: area step (choose_level → level override → `snap.resolve_area`), then one `fetch_all` per source; `retry`, `retry_area` |
| `sources.py` | Source labels/schema/options normalisation, `plan()` |
| `prep.py`, `advice.py` | Preprocess and expert-advice jobs (written by the teammate) |

Endpoints:
```
GET  /api/config  /api/countries  /api/areas  /api/sources
POST /api/area/validate   /api/profile   /api/area/snap   /api/snapshots
POST /api/area/levels     GET /api/area/levels/{job_id}
POST /api/fetch           GET /api/fetch/{job_id}   POST /api/fetch/{job_id}/retry/{source}   (source "area" = whole job)
POST /api/prep            GET /api/prep/area/{area_id}   GET /api/prep/{job_id}
POST /api/advice          GET /api/advice   GET /api/advice/jobs/{job_id}   GET /api/advice/{key}
POST /api/advice/{key}/approve   POST /api/advice/{key}/recheck
GET  /api/snapshot/{area_id}/{source}/{snapshot_id}/{file}   (whitelisted files)
```
Tests: `tests/test_api.py`, with `fetch_all`/`resolve_profile` mocked and a `FIXED_LEVEL` stub in the client fixture (otherwise tests hit the network). A `levelled` fixture uses a ticking cache clock.

---

## 5 · Frontend map (`ui/`)

- `index.html`: navy shell header (cache folder, LLM key state); **left pane** (Area section: mode seg snap/free, country combobox, upload, readout, area messages, snap panel, advanced min_share; Profile; Sources with per-source options and the district-level panel); **map region** (draw tools, layers panel, zoom, crosshair, hint, free banner, drop overlay, drawer); **right pane `#manifest`**: `h2` Manifest, `ol#lines` (lines 00–07), `#totals`, refresh switch, `#fetch-btn`, `#fetch-why`, `#no-cancel`, `#job-notes`, then the panels in work order `section#dockets` (Fetch) → `section#prep` → `section#advice`.
- `src/api.ts`: types and the `api` client.
- `src/map.ts`: `AreaMap` (MapLibre + terra-draw). Key fixes to keep: finish handler removes other polygons only on creation; vertex drags committed from `change` events (debounced 350 ms, live dashed outline); pointerup outside the canvas re-dispatched; street layers prefixed `st-` under `sheet-out`; labels only when a district's bbox ≥ 110×36 px; graceful mode when WebGL fails.
- `src/main.ts` (~1950 lines): state `S` (advice sub-state `A = S.advice`). Flow: validate → loadProfile → refreshTarget (loadLevels → loadSnap → loadPlan). Renderers: renderPrep, renderAdvice, renderMode, renderSnap, renderReadout, renderProfile, renderSources, renderManifest, renderDockets, renderTools, renderHint, renderLayersPanel, renderLock (`renderAll()` in that order). `details[data-keep]` open state survives re-renders (MutationObserver plus a toggle listener). **Don't drop this:** it fixed "error details collapse after 1 s".
- **Latest additions (in main.ts):**
  - *Result panels:* `panels` record, `panelOpen(k)`, `setPanel(k, open)`, `panelHtml(k, title, summary, body)`. Header = `h2.rp-head > button.rp-toggle[data-panel][aria-expanded][aria-controls]` with chevron, `.rp-title`, `.rp-sum`. Body `.rp-body > .rp-inner > .rp-pad`, collapsed via `.closed` (grid-template-rows 1fr→0fr, 220 ms, off under reduced motion). Sticky header. Keys: `fetch`, `prep`, `advice`. Prep start collapses fetch; advice start collapses fetch and prep; a new result sets its panel open. Summaries: "N of M sources ok" / "fetching…", "X cells · done" / "step i of 5" / "needs …" / "ready", "u of n scored" / "reading…" / "failed". **Future result panels must use `panelHtml` too** ("and any future ones").
  - *Advice list:* `AL = {filter, q, open:Set, all}`, `resetAdviceList`, `adviceKind` (scored / nodata / rephrase), `KIND_CHIP`, `adviceRowBody` (built only for open rows), `adviceVisible`, `adviceListRows`, `updateAdviceList` (re-renders only `#adv-list`, keeps scroll and search focus). Rows `li.adv-row > button.adv-rowhead[data-adv-row]` show `#n` + a one-line truncated text + a chip. One row open at a time unless "Expand all". Filters `[data-adv-filter]` (aria-pressed), search `#adv-search`, `#adv-expand`/`#adv-collapse`, `#adv-shown`. File order is kept (no "problems first"). `ol#adv-list` scrolls on its own (max-height min(62vh, 640px)); rows use `content-visibility:auto`.
- `src/styles.css`: tokens on `:root` (`--ground #f3f4f1`, `--ink`, `--ink-2`, `--ink-3`, `--hair`, `--rule`, `--carbon #2f4bb8`, `--carbon-soft`, `--ok`, `--bad`, `--warn`, spacing `--s*`, `--t-*`, `--ease`); global `[hidden]{display:none!important}`; desktop `html,body{overflow:hidden}` (the panes scroll).

### Design language ("Bill of Lading"; details in DESIGN.md and `.impeccable/design.json`)
Navy shell `#1d2b4a`, form-stock ground, carbon-blue values, numbered manifest lines 00–07, hairline rules, **no rounded corners**, boxed double-rule uppercase "stamps" (`.stamp ok|warn|muted|bad`: Reuse/Download/Pinned/Reused/Downloaded/Failed/Scored…). Quiet, precise Operate-mode UI: no decorative gradients or glow.

---

## 6 · Docs and artifacts

- `docs/ux/fetcher/`: Phase 1 UX (approved): `flow.md`/`flow.html`, `screens.md` (with an "Added after approval" section), `states.md`, `accessibility.md`, `wireframes-fetcher.html` (+ `_wireframe-src/`), `screenshots/01–45`. Add new screenshots with the next number (46+).
- `.impeccable/`: `config.json` (detector ignore entries with reasons), `design.json`, `surfaces/ui-index-html.md`, audit/review records.
- `README.md` has a "Fetcher UI" section (`./start.sh`).

---

## 7 · How the previous session verified work

1. `cd ui && npm run build` (tsc plus vite).
2. Python tests: `PYTHONPATH=src .venv/bin/python -m pytest -q -p no:warnings -o faulthandler_timeout=60`. Expected: 168 passed, 9 deselected (more if the teammate's `tests/test_loop.py` is collected).
3. Detector: `.claude/skills/impeccable/scripts/impeccable detect --json http://127.0.0.1:8000/` (expect 0 findings).
4. Browser walk-throughs with **playwright-core** and the cached Chrome for Testing:
   `~/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`, launch args `--use-angle=swiftshader --enable-unsafe-swiftshader` (WebGL for MapLibre in headless mode).
   The scripts and fixtures were copied to **`.handoff/pw/`** (git-excluded via `.git/info/exclude`). To run them, `npm i playwright-core` in that folder, then `node biglist.mjs <screenshot-dir>` etc. Useful ones:
   - `wollo.geojson`: the user's Ethiopia drawing (area `eth_negev_ca558ee4`). Typical setup: name "negev", country ETH, upload wollo.geojson, untick osm_roads/gtfs/public_facilities, fetch.
   - `biglist.mjs`: 400-item synthetic advice set served by `page.route` (writes nothing to disk); tests filters, search, expand all, scroll.
   - `autocollapse.mjs`: fetch → preprocess, checks panel auto-collapse and keyboard toggle.
   - `advice*.mjs` + `advice_eth.txt`: real LLM advice run (costs tokens; key in .env, never read it).
   - `prep*.mjs`, `levels.mjs`, `livelevels.mjs`, `modes.mjs`, `fetchmodes.mjs`, `override.mjs`, `labels.mjs`, `edit2.mjs`, `details.mjs`, `street.mjs`: the earlier features.
   - Offline simulation used a small proxy (`HTTP_PROXY=127.0.0.1:8899` plus an OFFLINE flag file); that script wasn't kept, so rewrite it if needed.

---

## 8 · Known issues and notes (reported, not fixed: outside UI scope)

- Negev level counting fails online because Overpass returns 502 on OSM level 8 (the backend raises). Offline, the level rule can't run for uncached probes.
- `SnapshotCache` snapshot ids have one-second resolution, so ids collide; the API works around it with `MIN_GAP_S=1.05` in levels.
- The auto-name can point to a folder whose level wasn't counted yet.
- The advice "Continue to planning" button is intentionally disabled (planning is out of scope).

---

## 9 · History of requests (all done)

impeccable init → Phase 1 UX (Intent) approved → Phase 2 build (API + UI + tests + screenshots + README) → auto country/name from the drawn box → dimmed street map toggle plus "only inside the area" clip (view must not move) → area modes snap/free → district-level rule with per-level table/override/progress → profile card without level → Preprocess step → live per-level list → labels only when zoomed in → bug fixes (error details collapsing; shape editing) → Expert advice step → **collapsible right-column panels plus numbered advice list (last; done and committed)**.
