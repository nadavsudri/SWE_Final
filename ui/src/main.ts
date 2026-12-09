import "./styles.css";
import { api, ApiError, type AdviceItem, type AdviceJob, type AdviceSet, type AdviceSetRow, type AreaIn, type AreaMode, type DistrictN, type Level, type LevelJob, type LoopJob, type LoopOptions, type LoopRound, type LoopRunRow, type LoopSetting, type PrepJob, type PrepOutput, type RunView, type SnapResp, type Config, type Country, type Geo, type Job, type JobRow, type PlanRow, type Profile, type SavedArea, type SourceSpec, type Validation } from "./api";
import { hydrateIcons, icon } from "./icons";
import { AreaMap, type PlanLayer, type Tool } from "./map";

// ── state ────────────────────────────────────────────────────────────
const S = {
  config: null as Config | null,
  countries: [] as Country[],
  specs: [] as SourceSpec[],
  saved: [] as SavedArea[],
  name: "",
  iso3: "",
  geom: null as Geo | null,
  validation: null as Validation | null,
  validating: false,
  profile: null as Profile | null,
  profileFor: "",
  profileLoading: false,
  profileError: "",
  plan: null as Record<string, PlanRow> | null,
  planError: "",
  included: new Set<string>(),
  overrides: {} as Record<string, Record<string, unknown>>,
  pinned: {} as Record<string, string>,
  open: new Set<string>(),
  refresh: false,
  job: null as Job | null,
  jobError: "",
  starting: false,
  uploadError: null as { file: string; message: string } | null,
  layers: { districts: 0, facilities: 0, hasDistricts: false, hasFacilities: false },
  drawer: null as null | { title: string; path: string; json: string; from: HTMLElement | null },
  replaced: null as Geo | null,
  facilities: [] as GeoJSON.Feature<GeoJSON.Point>[],
  facListOpen: false,
  countryAuto: true,   // country was filled in from the area, not chosen
  nameAuto: true,      // name was filled in, not typed
  shares: [] as { iso3: string; name: string; share: number }[],
  street: false,
  streetClip: false,
  streetBusy: false,
  streetError: "",
  mode: "snap" as "snap" | "free",
  minShare: 0.5,
  include: new Set<string>(),
  exclude: new Set<string>(),
  snap: null as SnapResp | null,
  snapping: false,
  snapError: "",
  levels: null as LevelJob | null,       // the rule's count per level (choose_level), with progress
  levelOverride: null as Level | null,    // the user's level, replacing the rule's choice
  // snapshots fetched per area (from every finished fetch), so a later friction-only fetch still counts
  fetched: {} as Record<string, Record<string, string>>,
  prep: null as PrepJob | null,
  prepStarting: false,
  prepError: "",
  prepRuns: [] as PrepOutput[],
  prepRunsFor: "",
  advice: {
    file: null as null | { name: string; text: string; items: string[]; error: string },
    budget: 10,
    job: null as AdviceJob | null,
    jobId: "",
    starting: false,
    error: "",
    result: null as AdviceSet | null,
    sentText: "",                      // the text behind the result, for Rephrase
    runId: "",
    editor: null as null | { text: string; line: number },
    sets: [] as AdviceSetRow[],
    rechecking: false,
    showUpload: false,
    jobBudget: 0,                      // the budget sent with the running job
    budgets: {} as Record<string, number>, // advice key -> the budget its example plans used (sets read in this session)
  },
  loop: {
    options: null as LoopOptions | null,
    values: {} as Record<string, string>,  // the settings form, as typed, per setting key
    budgetFor: "",                         // the advice set the budget field was prefilled for
    settingsOpen: null as boolean | null,  // null: open until a run is shown
    job: null as LoopJob | null,
    jobId: "",
    starting: false,
    error: "",
    note: "",
    run: null as RunView | null,           // the run on screen: the live one, or an earlier one
    selected: null as number | null,       // the round shown on the map instead of the final answer
    runs: [] as LoopRunRow[],
    runsFor: "",
  },
};
const PREP_NEEDS = ["worldpop", "boundaries", "friction"]; // what preprocessing reads besides facilities
const prepRunning = () => S.prepStarting || S.prep?.status === "running" || S.prep?.status === "queued";
const levelName = (l: Level) => `${l.provider === "osm" ? "OSM admin level" : "geoBoundaries"} ${l.level}`;
// the level the area will use: the user's override, else the rule's choice
const usedLevel = (): Level | null => S.levelOverride ?? (S.levels?.choice ? { provider: S.levels.choice.provider, level: S.levels.choice.level } : null);
const areaMode = (): AreaMode => ({ mode: S.mode, min_share: S.minShare, include: [...S.include], exclude: [...S.exclude] });
const pct = (x: number) => `${Math.round(x * 100)}%`;
const NE_TO_ISO: Record<string, string> = { PSX: "PSE", SDS: "SSD", SAH: "ESH" }; // Natural Earth codes that differ from ISO 3166
const PROFILE_FED = new Set(["boundaries", "osm_facilities"]);
const STORE = "leg-fetcher";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");
const announce = (msg: string) => { const a = $("announcer"); a.textContent = ""; setTimeout(() => (a.textContent = msg), 30); };
const label = (src: string) => S.specs.find((s) => s.source === src)?.label ?? src;
const two = (i: number) => String(i + 1).padStart(2, "0");
const ageText = (d: number) => (d < 1 ? "today" : `${Math.round(d)}\u00a0day${Math.round(d) === 1 ? "" : "s"}\u00a0old`);
// escaped sub-line text with snapshot ids set in mono and kept on one line
const sub = (s: string) => esc(s).replace(/(\d{4}-\d\d-\d\dT\d{6}Z)/g, '<span class="mono nowrap">$1</span>');
const running = () => !!S.job?.running || S.starting;

function areaIn(): AreaIn | null {
  if (!S.geom) return null;
  return { name: S.name.trim(), iso3: S.iso3, geojson: S.geom };
}

function persist(): void {
  try {
    sessionStorage.setItem(STORE, JSON.stringify({ name: S.name, iso3: S.iso3, geom: S.geom, overrides: S.overrides, pinned: S.pinned,
      mode: S.mode, minShare: S.minShare, include: [...S.include], exclude: [...S.exclude], levelOverride: S.levelOverride,
      included: [...S.included], refresh: S.refresh, jobId: S.job?.job_id ?? null }));
  } catch { /* storage unavailable: nothing to restore later */ }
}

// ── map ──────────────────────────────────────────────────────────────
const map = new AreaMap($("map"));
map.onAnnounce = announce;
map.legendBottom = () => { const l = $("map-layers"); return l.hidden ? 0 : l.offsetTop + l.offsetHeight; };
map.onArea = (g) => { S.geom = g; S.uploadError = null; S.replaced = null; clearChoices(); autoFill(); onAreaChanged(); };
map.onDistrictClick = (uid) => toggleDistrict(uid);
map.onStreetError = (msg) => { S.streetError = msg; renderLayersPanel(); };

// ── country + name from the area (editable; only fills what the user hasn't chosen) ──
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function autoFill(): void {
  if (!S.geom || map.failed) { S.shares = []; renderDetect(); return; }
  S.shares = map.countryShares(S.geom)
    .map((c) => ({ ...c, iso3: NE_TO_ISO[c.iso3] ?? c.iso3 }))
    .filter((c) => S.countries.some((x) => x.iso3 === c.iso3) && c.share >= 0.01);
  const top = S.shares[0];
  if (top && (S.countryAuto || !S.iso3)) { pickCountry(top.iso3, false); S.countryAuto = true; }
  if (S.nameAuto && S.iso3) {
    const c = S.countries.find((x) => x.iso3 === S.iso3);
    S.name = slug(c?.name ?? S.iso3); $<HTMLInputElement>("area-name").value = S.name;
  }
  renderDetect();
}
function renderDetect(): void {
  const el = $("country-detect");
  const top = S.shares[0];
  el.hidden = !top;
  if (!top) return;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const others = S.shares.filter((c) => c.iso3 !== S.iso3).slice(0, 3);
  const cur = S.shares.find((c) => c.iso3 === S.iso3);
  const lead = S.countryAuto && cur
    ? `<span>Country from the area: <b>${esc(countryText(S.iso3))}</b> ${pct(cur.share)}</span>`
    : cur ? `<span>${pct(cur.share)} of the area is in ${esc(countryText(S.iso3))}.</span>`
      : `<span>None of the area is in ${esc(countryText(S.iso3) || "the chosen country")}.</span>`;
  el.innerHTML = lead + (others.length ? `<span>${cur ? "Also" : "It is in"}: ${others.map((c) =>
    `<button class="link" type="button" data-use-country="${c.iso3}">${esc(c.name)} ${pct(c.share)}</button>`).join(", ")}</span>` : "");
}
$("country-detect").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-use-country]");
  if (!b) return;
  S.countryAuto = false; pickCountry(b.dataset.useCountry!, false);
  if (S.nameAuto) { S.name = slug(S.countries.find((x) => x.iso3 === S.iso3)?.name ?? S.iso3); $<HTMLInputElement>("area-name").value = S.name; onAreaChanged(); }
  renderDetect(); announce(`Country set to ${countryText(S.iso3)}.`);
});
map.onToolChange = () => { renderTools(); renderHint(); };
map.onReplaced = (prev) => { S.replaced = prev; renderReadout(); announce("The new shape replaced the previous area. Undo is available under 1 · Area."); };
$("map").addEventListener("focus", renderHint);
$("map").addEventListener("blur", () => ($("crosshair").hidden = true));

// ── area validation → profile → plan ─────────────────────────────────
let vTimer = 0, vSeq = 0;
function onAreaChanged(): void {
  dropFinishedJob();
  persist();
  renderReadout();
  renderHint();
  renderLayersPanel();
  clearTimeout(vTimer);
  vTimer = window.setTimeout(validate, 250);
}

async function validate(): Promise<void> {
  const a = areaIn();
  const seq = ++vSeq;
  if (!a) { S.validation = null; S.plan = null; renderAll(); return; }
  S.validating = true; renderReadout();
  try {
    const v = await api.validate(a);
    if (seq !== vSeq) return;
    S.validation = v;
  } catch (e) {
    if (seq !== vSeq) return;
    S.validation = { ok: false, warnings: [], errors: [{ code: "server", message: (e as Error).message }] };
  }
  S.validating = false;
  // an auto-filled name follows a cached area with the same shape, so its snapshots are reused
  const same = S.validation?.same_shape ?? [];
  if (S.nameAuto && same.length && S.validation?.area_id && !same.includes(S.validation.area_id)) {
    // the folder is <iso3>_<name slug>_<shape hash>: its middle part is the name that reuses it
    const cachedName = same[0].slice(S.iso3.length + 1, same[0].lastIndexOf("_"));
    if (cachedName) { S.name = cachedName; $<HTMLInputElement>("area-name").value = cachedName; announce(`This shape is already cached as “${cachedName}”; using that name.`); return validate(); }
  }
  renderAll();
  if (S.validation?.ok) {
    const key = `${S.iso3}|${S.validation.area_id}`;
    if (S.profileFor !== key) await loadProfile(false);
    await refreshTarget();
  }
}

async function loadProfile(refresh: boolean): Promise<void> {
  const a = areaIn();
  if (!a) return;
  S.profileLoading = true; S.profileError = ""; renderProfile();
  try {
    S.profile = await api.profile(a, refresh);
    S.profileFor = `${S.iso3}|${S.validation?.area_id}`;
    if (refresh) announce(S.profile.source === "llm" ? "The LLM chose a new profile." : "The LLM call failed; defaults are used.");
  } catch (e) {
    S.profileError = (e as Error).message;
  }
  S.profileLoading = false;
  renderProfile();
  renderSources();
}

let pTimer = 0, pSeq = 0;
function schedulePlan(): void { persist(); clearTimeout(pTimer); pTimer = window.setTimeout(refreshTarget, 250); }

// ── area modes: the area every source will use (snapped to whole districts, or the drawing) ──
async function refreshTarget(): Promise<void> {
  if (!(await loadLevels())) { S.snap = null; S.plan = null; map.setSnap(null, null); renderAll(); return; }
  await loadSnap();
  await loadPlan();
}

// ── district level: the rule counts usable districts per level (probing each once, then cached) ──
let lSeq = 0;
async function loadLevels(): Promise<boolean> {
  const a = areaIn();
  if (!a || !S.validation?.ok) { S.levels = null; return false; }
  const seq = ++lSeq;
  try {
    let j = await api.levels(a, areaMode());
    S.levels = j; renderLevelsProgress();
    while (j.status === "running") {
      await new Promise((r) => setTimeout(r, 400));
      if (seq !== lSeq) return false;
      j = await api.levelJob(j.job_id);
      S.levels = j; renderLevelsProgress();
    }
  } catch (e) {
    if (seq !== lSeq) return false;
    S.levels = { job_id: "", status: "failed", probing: null, probed: [], choice: null, error: (e as Error).message, area_id: "", mode: S.mode, min_share: S.minShare };
  }
  if (seq !== lSeq) return false;
  if (S.levels?.status === "done" && S.levelOverride && !S.levels.choice?.counts.some((c) => c.available && c.provider === S.levelOverride!.provider && c.level === S.levelOverride!.level)) {
    S.levelOverride = null; // the saved level doesn't exist for this drawing
  }
  if (S.levels?.status === "done") announce(`District level: ${levelName(usedLevel()!)}${S.levelOverride ? " (your choice)" : " (chosen by the rule)"}.`);
  else if (S.levels?.status === "failed") announce("Couldn't count districts per level. See the Districts source.");
  renderSources(); renderManifest();
  return S.levels?.status === "done";
}

function renderLevelsProgress(): void { renderSources(); renderManifest(); renderSnap(); }

function setLevel(l: Level | null): void {
  const rule = S.levels?.choice;
  S.levelOverride = l && rule && (l.provider !== rule.provider || l.level !== rule.level) ? l : null;
  clearChoices(); // other level, other district ids
  dropFinishedJob();
  announce(S.levelOverride ? `Using ${levelName(S.levelOverride)} (your choice).` : "Using the rule's level.");
  schedulePlan();
}

const LEVEL_ORDER = ["geoboundaries|ADM1", "geoboundaries|ADM2", "geoboundaries|ADM3", "geoboundaries|ADM4", "geoboundaries|ADM5",
  "osm|5", "osm|6", "osm|7", "osm|8", "osm|9", "osm|10"];
const shortLevel = (l: Level) => (l.provider === "osm" ? `OSM ${l.level}` : l.level);

/** One row per level, live while the rule checks them (geoBoundaries levels run in parallel). */
function levelRows(L: LevelJob): string {
  const done = S.levels?.status === "done";
  const used = usedLevel(), rule = L.choice;
  const country = S.countries.find((c) => c.iso3 === S.iso3)?.name ?? S.iso3;
  const rows = new Map<string, string>();
  for (const r of L.probed) {
    const key = `${r.provider}|${r.level}`;
    const isUsed = done && !!used && used.provider === r.provider && used.level === r.level;
    const isRule = done && !!rule && rule.provider === r.provider && rule.level === r.level;
    const t = r.seconds != null ? ` (${r.seconds.toFixed(1)} s${r.state === "cached" ? ", cached" : ""})` : r.state === "cached" ? " (cached)" : "";
    const text = {
      downloaded: `${fmtInt(r.usable)} district${r.usable === 1 ? "" : "s"}${t}`,
      cached: `${fmtInt(r.usable)} district${r.usable === 1 ? "" : "s"}${t}`,
      missing: "not available",
      "no unit": "no district in the area",
      skipped: "not checked (too many at a coarser level)",
      failed: "server didn't answer",
    }[r.state];
    const sub = (r.state === "downloaded" || r.state === "cached") && r.touched !== r.usable
      ? `<span class="lvl-sub">${fmtInt(r.touched)} touched; ${S.mode === "snap" ? `${pct(S.minShare)}+ inside` : "all count"}</span>` : "";
    const usable = (r.state === "downloaded" || r.state === "cached") && r.usable > 0;
    const tag = isUsed && S.levelOverride ? `<span class="stamp carbon">your choice</span>` : isRule ? `<span class="stamp ok">rule's choice</span>` : "";
    rows.set(key, `<li class="lvl-row ${r.state.replace(" ", "-")}${isUsed ? " chosen" : ""}">
      ${done ? `<input type="radio" name="lvl" value="${esc(key)}" aria-label="Use ${esc(levelName(r))}" ${isUsed ? "checked" : ""} ${!usable || running() ? "disabled" : ""}/>` : "<span></span>"}
      <span><b>${esc(shortLevel(r))}</b> — ${r.state === "failed" ? `<span class="lvl-warn"><span class="ic">${icon("alert")}</span>${text}</span>` : text} ${tag}${sub}</span></li>`);
  }
  for (const r of L.in_progress ?? []) {
    const key = `${r.provider}|${r.level}`;
    if (rows.has(key)) continue;
    rows.set(key, `<li class="lvl-row checking"><span class="spinner-inline" aria-hidden="true"></span>
      <span>${esc(country)} · <b>${esc(shortLevel(r))}</b> — checking… ${Math.round(r.elapsed_s)} s</span></li>`);
  }
  const ordered = [...rows.entries()].sort(([a], [b]) => LEVEL_ORDER.indexOf(a) - LEVEL_ORDER.indexOf(b)).map(([, v]) => v);
  return ordered.length ? `<ol class="lvl-list" aria-label="District levels">${ordered.join("")}</ol>` : "";
}

function levelPanel(): string {
  const L = S.levels;
  if (!L) return `<p class="hint">Appears when the area is set.</p>`;
  if (L.status === "running") {
    return `<p class="lvl-progress" role="status"><span class="spinner-inline" aria-hidden="true"></span>Checking district levels… ${L.probed.length} done. Each level is downloaded once, then cached.</p>${levelRows(L)}`;
  }
  if (L.status === "failed") {
    return `<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Couldn't choose a district level</b><p>${esc(plainError(L.error ?? ""))}</p>
      <details class="line-raw" data-keep="levels-err"><summary>Error details</summary><code>${esc(L.error ?? "")}</code></details>
      <div class="note-actions"><button class="btn btn-sm" type="button" id="lvl-retry"><span class="ic">${icon("retry")}</span>Retry</button></div></div>${levelRows(L)}`;
  }
  const c = L.choice!;
  return `<p class="lvl-reason">${S.levelOverride ? `Using <b>${esc(levelName(S.levelOverride))}</b> (your choice). The rule picked ${esc(levelName(c))}: ${esc(c.reason)}.`
      : `The rule picked <b>${esc(levelName(c))}</b>: ${esc(c.reason)}.`}</p>
    ${c.in_range ? "" : `<div class="note warn"><span class="ic">${icon("alert")}</span><b>No level has 10-100 usable districts; using the closest.</b><p>Pick another level below if a different one fits better.</p></div>`}
    ${levelRows(L)}
    <p class="hint">Districts: ${S.mode === "snap" ? `those at least ${pct(S.minShare)} inside the drawing` : "every district the drawing touches"}. Pick a level to use it instead.</p>
    ${S.levelOverride ? `<button class="btn btn-sm" type="button" id="lvl-reset">Use the rule's choice</button>` : ""}`;
}

let sSeq = 0;
async function loadSnap(): Promise<void> {
  const a = areaIn();
  if (S.mode !== "snap" || !a || !S.validation?.ok) {
    S.snap = null; S.snapError = ""; map.setSnap(null, null); renderSnap(); return;
  }
  const seq = ++sSeq;
  S.snapping = true; S.snapError = ""; renderSnap(); renderManifest();
  try {
    const r = await api.snap(a, S.overrides, areaMode(), S.levelOverride);
    if (seq !== sSeq) return;
    S.snap = r;
    map.setSnap(r.districts, r.geojson);
    if (r.ok) announce(`Snapped to ${r.districts.filter((d) => d.included).length} whole districts, ${fmtInt(r.km2 ?? 0)} square kilometres.`);
    else if (r.error) announce(r.error.code === "no_district_qualifies" ? "No district reaches the threshold. Fixes are listed under the area." : "Couldn't get the districts for the drawing.");
  } catch (e) {
    if (seq !== sSeq) return;
    S.snap = null; S.snapError = (e as Error).message; map.setSnap(null, null);
  }
  S.snapping = false;
  renderSnap(); renderReadout(); renderManifest(); renderLayersPanel();
}

function clearChoices(): void { S.include.clear(); S.exclude.clear(); }

// a finished fetch belongs to the area it was made for: once the area changes, show the new plan
function dropFinishedJob(): void {
  if (S.job && !S.job.running) { S.job = null; S.jobError = ""; renderDockets(); }
}

function toggleDistrict(uid: string): void {
  if (running() || S.mode !== "snap") return;
  const d = S.snap?.districts.find((x) => x.unit_id === uid);
  if (!d) return;
  if (d.included) { if (S.include.has(uid)) S.include.delete(uid); else S.exclude.add(uid); }
  else { if (S.exclude.has(uid)) S.exclude.delete(uid); else S.include.add(uid); }
  announce(`${d.name ?? uid} ${d.included ? "removed" : "added"}. Re-snapping.`);
  dropFinishedJob();
  schedulePlan();
}

const REASON: Record<string, string> = { majority: "majority inside", minority: "minority inside", "added by user": "added by you", "removed by user": "removed by you" };

function renderSnap(): void {
  const p = $("snap-panel");
  p.hidden = S.mode !== "snap" || !S.validation?.ok;
  if (p.hidden) return;
  const u = usedLevel();
  const rule = `<p class="snap-rule">${u ? `Districts: <b>${esc(levelName(u))}</b> (${S.levelOverride ? "your choice" : "chosen by the rule"}). ` : ""}A district is included when at least <b>${pct(S.minShare)}</b> of it is inside the drawing (change it under Advanced). Click a district on the map, or tick it here, to add or remove it.</p>`;
  if (S.levels?.status === "running") {
    p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing<span>choosing the level…</span></h3>${rule}<p class="lvl-progress" style="padding:8px 12px"><span class="spinner-inline" aria-hidden="true"></span>Checking district levels${S.levels.in_progress?.length ? `: ${S.levels.in_progress.map((x) => esc(shortLevel(x))).join(", ")}` : ""}… (details in 3 · Sources, Districts)</p>`;
    return;
  }
  if (S.levels?.status === "failed") {
    p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing</h3><div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>No district level to snap to</b><p>${esc(S.levels.error ?? "")}</p><div class="note-actions"><button class="btn btn-sm btn-quiet" type="button" data-set-mode="free">Use the free polygon instead</button></div></div>`;
    return;
  }
  if (S.snapping && !S.snap) {
    p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing<span>checking…</span></h3>${rule}<div style="padding:8px 12px"><div class="skeleton" style="width:80%"></div><div class="skeleton" style="width:60%"></div></div>`;
    return;
  }
  if (S.snapError) {
    p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing</h3><div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Can't snap with these choices</b><p>${esc(S.snapError)}</p><div class="note-actions"><button class="btn btn-sm" type="button" id="snap-reset">Clear my additions and removals</button></div></div>`;
    return;
  }
  const r = S.snap;
  if (!r) { p.innerHTML = ""; return; }
  if (r.error?.code === "boundaries_failed") {
    p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing</h3><div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Couldn't get the districts for the drawing</b>
      <p>Snapping needs the districts first. ${esc(plainError(r.error.message))}</p><details class="line-raw" data-keep="snap-err"><summary>Error details</summary><code>${esc(r.error.message)}</code></details>
      <div class="note-actions"><button class="btn btn-sm" type="button" id="snap-retry"><span class="ic">${icon("retry")}</span>Retry</button><button class="btn btn-sm btn-quiet" type="button" data-set-mode="free">Use the free polygon instead</button></div></div>`;
    return;
  }
  const inc = r.districts.filter((d) => d.included).length;
  let none = "";
  if (r.error?.code === "no_district_qualifies") {
    const best = r.districts.slice().sort((a, b) => b.share_inside_area - a.share_inside_area).slice(0, 3)
      .map((d) => `${esc(d.name ?? d.unit_id)} ${pct(d.share_inside_area)}`).join(", ");
    none = `<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>No district is at least ${pct(S.minShare)} inside the drawing</b>
      <p>The whole-district area would be empty, so there is nothing to fetch yet. Closest: ${best || "none"}.</p>
      <div class="snap-fixes"><button class="btn btn-sm" type="button" id="fix-add">Add districts: click them on the map or tick them below</button>
      <button class="btn btn-sm" type="button" id="fix-level">Pick another district level (Districts source)</button>
      <button class="btn btn-sm" type="button" id="fix-draw">Draw a larger area</button></div></div>`;
  }
  p.innerHTML = `<h3 class="snap-head" id="snap-head">Districts in the drawing<span>${inc} of ${r.districts.length} included${S.snapping ? " · updating…" : ""}</span></h3>${rule}${none}
    <ul class="snap-list">${r.districts.map((d) => `<li><label><input type="checkbox" class="check" data-district="${esc(d.unit_id)}" ${d.included ? "checked" : ""} ${running() ? "disabled" : ""}/>
      <span><span>${esc(d.name ?? d.unit_id)}</span><span class="why">${REASON[d.reason] ?? d.reason}${d.fully_inside ? " · fully inside" : ""}</span></span>
      <span class="share">${pct(d.share_inside_area)}</span></label></li>`).join("")}</ul>`;
}
$("snap-panel").addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.district) toggleDistrict(t.dataset.district);
});
$("snap-panel").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#snap-retry")) { loadSnap().then(loadPlan); return; }
  if (t.closest("#snap-reset")) { clearChoices(); schedulePlan(); return; }
  const m = t.closest<HTMLElement>("[data-set-mode]");
  if (m) { setMode(m.dataset.setMode as "snap" | "free"); return; }
  if (t.closest("#fix-add")) { (document.querySelector("#snap-panel [data-district]:not(:checked)") as HTMLElement | null)?.focus(); return; }
  if (t.closest("#fix-level")) {
    S.open.add("boundaries"); $("sources-body").closest(".sec")?.querySelector<HTMLButtonElement>(".sec-toggle[aria-expanded=false]")?.click();
    renderSources();
    const lv = document.querySelector<HTMLInputElement>("#lvl-panel input[name=lvl]:not(:checked):not(:disabled)") ?? document.querySelector<HTMLElement>("#lvl-panel") as HTMLInputElement | null;
    lv?.scrollIntoView({ block: "center" }); lv?.focus();
    announce("District levels table: pick another level.");
    return;
  }
  if (t.closest("#fix-draw")) { map.setTool("rect"); $("map").focus(); announce("Rectangle tool. Draw a larger area."); }
});

function setMode(m: "snap" | "free"): void {
  if (running() || m === S.mode) return;
  S.mode = m;
  dropFinishedJob();
  renderMode();
  announce(m === "free" ? "Free polygon. Expert advice will be taken into account only for districts the polygon covers completely."
    : "Whole districts. The area becomes the districts the drawing mostly covers.");
  schedulePlan();
}

function renderMode(): void {
  document.querySelectorAll<HTMLButtonElement>(".mode-pick [data-mode]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.mode === S.mode)); b.disabled = running();
  });
  const free = S.mode === "free";
  $("mode-hint").innerHTML = free
    ? `<b style="color:var(--warn)">Expert advice will be taken into account only for districts the polygon covers completely.</b>`
    : "The area becomes the whole districts the drawing mostly covers, so every cell belongs to one district.";
  $("free-banner").hidden = !free;
  $("map-region").classList.toggle("free", free);
  $<HTMLInputElement>("min-share").disabled = free || running();
}
document.querySelector(".mode-pick")!.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-mode]");
  if (b) setMode(b.dataset.mode as "snap" | "free");
});
document.querySelector(".mode-pick .seg")!.addEventListener("keydown", (e) => {
  const k = (e as KeyboardEvent).key;
  if (k !== "ArrowLeft" && k !== "ArrowRight") return;
  setMode(S.mode === "snap" ? "free" : "snap");
  (document.querySelector(`.mode-pick [data-mode="${S.mode}"]`) as HTMLElement).focus();
});
$<HTMLInputElement>("min-share").addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  const v = Number(t.value.replace(",", "."));
  const ok = t.value.trim() !== "" && v > 0 && v <= 1;
  t.setAttribute("aria-invalid", String(!ok));
  document.getElementById("min-share-err")?.remove();
  if (!ok) { t.insertAdjacentHTML("afterend", `<p class="field-error" id="min-share-err"><span class="ic">${icon("alert")}</span>Use a number more than 0 and at most 1, e.g. 0.5</p>`); return; }
  S.minShare = v; dropFinishedJob(); schedulePlan();
});

async function loadPlan(): Promise<void> {
  const a = areaIn();
  if (!a || !S.validation?.ok) return;
  if (S.mode === "snap" && !S.snap?.ok) { S.plan = null; renderSources(); renderManifest(); return; }
  const seq = ++pSeq;
  try {
    const plan = await api.plan(a, S.overrides, areaMode(), S.levelOverride);
    if (seq !== pSeq) return;
    S.plan = plan; S.planError = "";
    for (const [src, id] of Object.entries(S.pinned)) if (!plan[src]?.snapshots.some((s) => s.id === id)) delete S.pinned[src];
  } catch (e) {
    if (seq !== pSeq) return;
    S.plan = null; S.planError = (e as Error).message;
  }
  renderSources(); renderManifest();
}

// ── header ───────────────────────────────────────────────────────────
function renderHeader(): void {
  const c = S.config;
  $("cache-root").textContent = c?.cache_root ?? "unknown";
  const k = $("key-status");
  k.innerHTML = c?.llm_key_present ? `<span class="ic">${icon("key")}</span>LLM key set`
    : `<span class="ic">${icon("nokey")}</span>No LLM key: defaults will be used`;
}

// ── area section ─────────────────────────────────────────────────────
function renderReadout(): void {
  const v = S.validation;
  const ro = $("readout");
  ro.hidden = !(v?.ok || (v && v.area_id));
  if (v?.bbox) {
    const sn = S.mode === "snap" ? S.snap : null;
    const snapped = sn?.ok ? `${fmtInt(sn.km2 ?? 0)} km² · ${sn.districts.filter((d) => d.included).length} whole districts`
      : S.mode === "snap" ? (S.snapping ? "snapping…" : sn?.error?.code === "no_district_qualifies" ? "empty: no district qualifies (see below)"
        : sn?.error ? "couldn't snap (see below)" : "not snapped yet") : "same as drawn (free polygon)";
    ro.innerHTML = `<div><dt>Bounding box</dt><dd class="mono">${v.bbox.map((x) => x.toFixed(2)).join(", ")}</dd></div>
      <div><dt>Drawn</dt><dd>${fmtInt(v.km2 ?? 0)} km²</dd></div>
      <div><dt>${S.mode === "snap" ? "Snapped" : "Fetched"}</dt><dd>${snapped}</dd></div>
      <div><dt>area_id</dt><dd class="mono">${esc(sn?.ok ? sn.area_id : v.area_id ?? "")}</dd></div>
      ${sn?.ok ? `<div><dt>Drawing</dt><dd class="mono">${esc(sn.drawn_area_id)}</dd></div>` : ""}`;
  }
  ro.style.opacity = S.validating ? "0.55" : "";
  const msgs: string[] = [];
  if (S.validating) msgs.push(`<p class="hint" role="status">Checking the area…</p>`);
  for (const e of (S.mode === "snap" && S.snap?.ok ? S.snap.size_errors : [])) {
    msgs.push(`<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>The snapped area is too large</b><p>${esc(e.message)} Remove districts or draw a smaller area.</p></div>`);
  }
  for (const e of v?.errors ?? []) {
    msgs.push(`<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>${e.code === "too_large" ? "Too large to fetch" : "Can't use this area"}</b><p>${esc(e.message)}</p></div>`);
  }
  for (const w of v?.warnings ?? []) {
    const t = { large: "Large area", outside_country: "Partly outside the country", border_unknown: "Border not checked" }[w.code] ?? "Note";
    msgs.push(`<div class="note warn"><span class="ic">${icon("alert")}</span><b>${t}</b><p>${esc(w.message)}</p></div>`);
  }
  if (S.replaced) msgs.unshift(`<div class="note info"><span class="ic">${icon("info")}</span><b>Area replaced</b><p>There is only ever one area: the new shape replaced the previous one.</p><div class="note-actions"><button class="btn btn-sm" type="button" id="undo-replace">Undo</button><button class="btn btn-sm btn-quiet" type="button" id="keep-replace">Keep the new one</button></div></div>`);
  $("area-msgs").innerHTML = msgs.join("");
  const ue = $("upload-error");
  ue.hidden = !S.uploadError;
  if (S.uploadError) ue.innerHTML = `<b>${esc(S.uploadError.file)} wasn't used</b>${esc(S.uploadError.message)} The previous area is kept.`;
  const km = S.mode === "snap" && S.snap?.ok ? S.snap.km2 ?? 0 : v?.km2 ?? 0;
  $("area-sum").textContent = v?.ok ? `${S.name || "unnamed"} · ${S.iso3} · ${S.mode === "snap" ? "whole districts" : "free"} · ${fmtInt(km)} km²` : "";
}

// country combobox
const cInput = $<HTMLInputElement>("country-input");
const cList = $<HTMLUListElement>("country-list");
let cActive = -1, cMatches: Country[] = [];
function countryText(iso3: string): string {
  const c = S.countries.find((x) => x.iso3 === iso3);
  return c ? `${c.name} (${c.iso3})` : "";
}
function openCountries(): void {
  const q = cInput.value.trim().toLowerCase().replace(/\s*\([a-z]{3}\)$/, "");
  cMatches = S.countries.filter((c) => !q || c.name.toLowerCase().includes(q) || c.iso3.toLowerCase() === q).slice(0, 60);
  if (q.length === 3) cMatches.sort((a, b) => Number(b.iso3.toLowerCase() === q) - Number(a.iso3.toLowerCase() === q));
  cActive = cMatches.length ? 0 : -1;
  cList.innerHTML = cMatches.length
    ? cMatches.map((c, i) => `<li role="option" id="co-${c.iso3}" aria-selected="${i === cActive}" data-iso3="${c.iso3}"><span>${esc(c.name)}</span><span class="mono">${c.iso3}</span></li>`).join("")
    : `<li class="combo-empty" role="option" aria-disabled="true">No country matches “${esc(cInput.value)}”. Try the name or a 3-letter code.</li>`;
  cList.hidden = false;
  cInput.setAttribute("aria-expanded", "true");
  cInput.setAttribute("aria-activedescendant", cMatches[cActive] ? `co-${cMatches[cActive].iso3}` : "");
}
function closeCountries(): void { cList.hidden = true; cInput.setAttribute("aria-expanded", "false"); }
function pickCountry(iso3: string, fit = true): void {
  const changed = iso3 !== S.iso3;
  S.iso3 = iso3;
  cInput.value = countryText(iso3);
  closeCountries();
  map.setCountry(iso3, fit && !S.geom);
  if (changed) { S.profileFor = ""; onAreaChanged(); }
}
cInput.addEventListener("input", openCountries);
cInput.addEventListener("focus", () => { cInput.select(); });
cInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (cList.hidden) openCountries();
    if (!cMatches.length) return;
    cActive = (cActive + (e.key === "ArrowDown" ? 1 : cMatches.length - 1)) % cMatches.length;
    cList.querySelectorAll("li").forEach((li, i) => li.setAttribute("aria-selected", String(i === cActive)));
    cInput.setAttribute("aria-activedescendant", `co-${cMatches[cActive].iso3}`);
    cList.children[cActive]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && !cList.hidden && cMatches[cActive]) {
    e.preventDefault(); S.countryAuto = false; pickCountry(cMatches[cActive].iso3); renderDetect();
  } else if (e.key === "Escape") {
    closeCountries(); cInput.value = countryText(S.iso3);
  }
});
cInput.addEventListener("blur", () => setTimeout(() => {
  if (!cList.hidden) closeCountries();
  if (cInput.value !== countryText(S.iso3)) {
    const q = cInput.value.trim().toLowerCase();
    const m = S.countries.find((c) => c.iso3.toLowerCase() === q || c.name.toLowerCase() === q);
    if (m) pickCountry(m.iso3); else cInput.value = countryText(S.iso3);
  }
}, 120));
cList.addEventListener("mousedown", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-iso3]");
  if (li) { e.preventDefault(); S.countryAuto = false; pickCountry(li.dataset.iso3!); renderDetect(); }
});

$("area-msgs").addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#undo-replace") && S.replaced) {
    const prev = S.replaced; S.replaced = null;
    await map.setArea(prev, false); S.geom = prev; map.setTool("edit"); announce("Previous area restored."); onAreaChanged();
  } else if (t.closest("#keep-replace")) { S.replaced = null; renderReadout(); }
});
$<HTMLInputElement>("area-name").addEventListener("input", (e) => { S.name = (e.target as HTMLInputElement).value; S.nameAuto = !S.name.trim(); onAreaChanged(); });

// upload + drop
async function useFile(file: File): Promise<void> {
  if (running()) { announce("Inputs are locked while fetching."); return; }
  const text = await file.text();
  let geom: Geo | null = null;
  try {
    const v = await api.validate({ name: S.name || "upload", iso3: S.iso3 || "ISR", geojson: text });
    // only unreadable files are rejected; a readable area that is too large loads and shows its block
    const errs = v.errors.filter((e) => e.code === "invalid" && !/^Name is required|^Choose a country/.test(e.message));
    if (errs.length) { S.uploadError = { file: file.name, message: errs.map((e) => e.message).join(" ") }; renderReadout(); announce(`${file.name} wasn't used. ${errs[0].message}`); return; }
    let g = JSON.parse(text);
    if (g.type === "FeatureCollection") g = g.features[0];
    if (g.type === "Feature") g = g.geometry;
    geom = g as Geo;
  } catch (e) {
    S.uploadError = { file: file.name, message: (e as Error).message }; renderReadout(); return;
  }
  S.uploadError = null;
  S.geom = geom;
  clearChoices();
  renderLayersPanel(); // the legend is part of the fit's padding, so it must be laid out first
  await map.setArea(geom, true);
  autoFill();
  if (S.nameAuto && !S.iso3) { S.name = slug(file.name.replace(/\.(geo)?json$/i, "")); $<HTMLInputElement>("area-name").value = S.name; }
  map.setTool("edit");
  announce(`Area from ${file.name} loaded.`);
  onAreaChanged();
}
$("upload-btn").addEventListener("click", () => $<HTMLInputElement>("upload-input").click());
$<HTMLInputElement>("upload-input").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) useFile(f);
  (e.target as HTMLInputElement).value = "";
});
const region = $("map-region");
let dragDepth = 0;
region.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types.includes("Files")) { dragDepth++; $("drop-overlay").hidden = false; } });
region.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop-overlay").hidden = true; } });
region.addEventListener("dragover", (e) => e.preventDefault());
region.addEventListener("drop", (e) => {
  e.preventDefault(); dragDepth = 0; $("drop-overlay").hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) useFile(f);
});

// ── draw tools, hint ─────────────────────────────────────────────────
let currentTool: Tool = null;
function renderTools(): void {
  const tools: [Tool, string, string][] = [["rect", "rect", "Draw rectangle"], ["poly", "poly", "Draw polygon"], ["edit", "edit", "Edit vertices"]];
  const t = (map as unknown as { tool: Tool }).tool;
  currentTool = t;
  const lock = running();
  $("draw-tools").innerHTML = tools.map(([id, ic, lbl]) =>
    `<button class="icon-btn" type="button" data-tool="${id}" aria-pressed="${t === id}" aria-label="${lbl}" title="${lbl}" ${lock || (id === "edit" && !S.geom) ? "disabled" : ""}><span class="ic">${icon(ic)}</span></button>`).join("")
    + `<div class="sep"></div><button class="icon-btn" type="button" data-tool="delete" aria-label="Delete area" title="Delete area" ${lock || !S.geom ? "disabled" : ""}><span class="ic">${icon("trash")}</span></button>`;
}
$("draw-tools").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-tool]");
  if (!b) return;
  const t = b.dataset.tool!;
  if (t === "delete") { map.clearArea(); announce("Area deleted."); return; }
  map.setTool(currentTool === t ? null : (t as Tool));
  if (t !== "edit") $("map").focus();
  announce(t === "rect" ? "Rectangle tool. Drag on the map, or press Enter twice to set two corners at the crosshair."
    : t === "poly" ? "Polygon tool. Click to add points, or press Enter at the crosshair; F finishes." : "Edit tool. Drag a vertex, or press ] to pick one and Alt+arrows to move it.");
});
$("draw-tools").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const bs = [...$("draw-tools").querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const i = bs.indexOf(document.activeElement as HTMLButtonElement);
  bs[(i + (e.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length]?.focus();
  e.preventDefault();
});
$("map-zoom").innerHTML = `<button class="icon-btn" type="button" data-z="in" aria-label="Zoom in"><span class="ic">${icon("plus")}</span></button><button class="icon-btn" type="button" data-z="out" aria-label="Zoom out"><span class="ic">${icon("minus")}</span></button><button class="icon-btn" type="button" data-z="fit" aria-label="Fit the area"><span class="ic">${icon("fit")}</span></button>`;
$("map-zoom").addEventListener("click", (e) => {
  const z = (e.target as HTMLElement).closest<HTMLElement>("[data-z]")?.dataset.z;
  if (z === "in") map.zoomBy(1); else if (z === "out") map.zoomBy(-1); else if (z === "fit") map.fitArea();
});

function renderHint(): void {
  const t = currentTool;
  const focused = document.activeElement === $("map");
  $("crosshair").hidden = !(focused && (t === "rect" || t === "poly"));
  const h = $("map-hint");
  h.hidden = !!S.geom || t !== null;
  h.innerHTML = `<b>Draw a rectangle or polygon</b><span class="hint">Pick a tool top-left, or drop a GeoJSON file here. Keyboard: Tab to the tools, then use Enter on the map to place points.</span>`;
  const v = S.validation;
  $("map-summary").textContent = S.geom && v?.km2 ? `Area ${S.name || "unnamed"}, ${fmtInt(v.km2)} square kilometres.` : "";
}

// ── profile ──────────────────────────────────────────────────────────
function renderProfile(): void {
  const body = $("profile-body");
  const p = S.profile;
  if (!S.validation?.ok) { body.innerHTML = `<p class="hint">Appears when a country and an area are set.</p>`; $("profile-sum").textContent = ""; return; }
  if (S.profileLoading && !p) { body.innerHTML = `<div class="skeleton" style="width:70%"></div><div class="skeleton" style="width:90%"></div><div class="skeleton" style="width:55%"></div>`; return; }
  if (S.profileError && !p) { body.innerHTML = `<div class="note block"><span class="ic">${icon("alert")}</span><b>Couldn't load the profile</b><p>${esc(S.profileError)}</p></div>`; return; }
  if (!p) return;
  const badge = p.status === "llm" ? `<span class="stamp carbon">Chosen by the LLM</span>`
    : p.status === "default_no_key" ? `<span class="stamp">Default · no LLM key</span>` : `<span class="stamp warn">Default · LLM call failed</span>`;
  const key = !!S.config?.llm_key_present;
  const tags = p.facility_tags.map(([k, v]) => `${k}=${v}`).join(", ");
  body.innerHTML = `<div class="profile-top">${badge}</div>
    <dl class="kv"><dt>Facilities</dt><dd>${esc(tags)}</dd></dl>
    ${p.source === "llm" && p.rationale ? `<p class="quote">“${esc(p.rationale)}”</p>` : ""}
    ${p.status === "default_llm_failed" && p.note ? `<p class="hint" style="margin-top:6px">${esc(p.note)}</p>` : ""}
    <p class="hint" style="margin-top:6px">The LLM only decides which facilities count. The district level is chosen by a rule (see 3 · Sources, Districts). Pre-fills the facilities options below.</p>
    <div class="row-actions"><button class="btn btn-sm" id="ask-llm" type="button" ${key && !S.profileLoading && !running() ? "" : "disabled"} ${key ? "" : 'aria-describedby="nokey"'}>
      <span class="ic">${icon("retry")}</span>${S.profileLoading ? "Asking…" : "Ask the LLM again"}</button>
      ${key ? "" : `<span class="hint" id="nokey">Needs ANTHROPIC_API_KEY in .env (restart after adding it)</span>`}</div>
    ${S.profileError ? `<p class="field-error"><span class="ic">${icon("alert")}</span>${esc(S.profileError)}</p>` : ""}`;
  $("profile-sum").textContent = p.source === "llm" ? "LLM" : "Default";
  document.getElementById("ask-llm")?.addEventListener("click", async () => { await loadProfile(true); await refreshTarget(); });
}

// ── sources ──────────────────────────────────────────────────────────
function effective(src: string, field: string): unknown {
  const o = S.overrides[src];
  if (o && field in o) return o[field];
  const fromProfile = S.profile?.fetcher_options?.[src]?.[field];
  if (fromProfile !== undefined) return fromProfile;
  return S.specs.find((s) => s.source === src)?.options[field]?.default;
}
function setOpt(src: string, field: string, value: unknown): void {
  if (src === "boundaries") clearChoices(); // another level or provider: other district ids
  (S.overrides[src] ??= {})[field] = value;
  schedulePlan();
}

function rowState(src: string): { word: string; cls: string; sub: string } {
  const p = S.plan?.[src];
  if (!S.included.has(src)) return { word: "Excluded", cls: "muted", sub: "not fetched" };
  if (p && Object.keys(p.errors).length) return { word: "Fix options", cls: "bad", sub: Object.values(p.errors)[0] };
  if (S.pinned[src]) return { word: "Pinned", cls: "carbon", sub: `pinned ${S.pinned[src]}` };
  if (src === "boundaries" && S.levels?.status === "running") return { word: "", cls: "muted", sub: `counting districts per level${S.levels.probing ? ` (${S.levels.probing.level})` : ""}…` };
  if (src === "boundaries" && S.levels?.status === "failed") return { word: "Failed", cls: "bad", sub: "couldn't choose a district level" };
  if (!p) return { word: "", cls: "muted", sub: !S.validation?.ok ? "set the area first"
    : S.mode === "snap" && S.snap && !S.snap.ok ? "waits for a usable area (see 1 · Area)" : "checking the cache…" };
  if (S.refresh) return { word: "Download", cls: "", sub: "Refresh is on" };
  if (src === "boundaries" && usedLevel()) {
    const u = usedLevel()!, cnt = S.levels?.choice?.counts.find((c) => c.provider === u.provider && c.level === u.level);
    const lvl = `${levelName(u)}${cnt ? ` · ${cnt.usable} usable` : ""} · ${S.levelOverride ? "your choice" : "chosen by the rule"}`;
    if (p.decision === "reuse") return { word: "Reuse", cls: "ok", sub: `${lvl} · ${p.snapshot_id}` };
    return { word: "Download", cls: "", sub: lvl };
  }
  if (p.decision === "reuse") {
    const s = p.snapshots.find((x) => x.id === p.snapshot_id);
    return { word: "Reuse", cls: "ok", sub: `${p.snapshot_id} · ${s ? ageText(s.age_days) : ""}` };
  }
  const why = { no_snapshot: "no snapshot for this area", params_changed: "options changed since the last snapshot", expired: `older than ${p.ttl_days} days` }[p.reason ?? "no_snapshot"];
  return { word: "Download", cls: "", sub: why };
}

function optionsHtml(src: string): string {
  if (src === "boundaries") return `<div class="lvl" id="lvl-panel">${levelPanel()}</div>${optionsFields(src)}`;
  return optionsFields(src);
}

function optionsFields(src: string): string {
  const spec = S.specs.find((s) => s.source === src)!;
  const err = S.plan?.[src]?.errors ?? {};
  const fe = (f: string) => (err[f] ? `<p class="field-error" id="err-${src}-${f}"><span class="ic">${icon("alert")}</span>${esc(err[f])}</p>` : "");
  const inv = (f: string) => (err[f] ? `aria-invalid="true" aria-describedby="err-${src}-${f}"` : "");
  const parts: string[] = [];
  if (PROFILE_FED.has(src) && S.overrides[src] && Object.keys(S.overrides[src]).length) {
    parts.push(`<p class="edited"><span>Edited: differs from the profile.</span><button class="link" type="button" data-reset="${src}">Reset to profile</button></p>`);
  }
  const fields: string[] = [];
  for (const [f, o] of Object.entries(spec.options)) {
    const id = `opt-${src}-${f}`;
    const v = effective(src, f);
    const capName = { year: "Year", resolution: "Resolution", provider: "Provider", levels: "Levels, coarse to fine (last = districts)", tags: "Tags (any match counts)", highway_types: "Highway types", max_feeds: "Max feeds" }[f] ?? f;
    if (o.type === "int") {
      fields.push(`<label class="field"><span class="cap">${capName}</span><input class="input" id="${id}" inputmode="numeric" data-src="${src}" data-f="${f}" data-kind="int" value="${esc(v)}" ${inv(f)} /><span class="hint">${o.min}–${o.max}</span>${fe(f)}</label>`);
    } else if (o.type === "enum") {
      const names: Record<string, string> = { geoboundaries: "geoBoundaries", osm: "OpenStreetMap" };
      fields.push(`<fieldset class="field" style="border:0;padding:0;margin:0"><legend class="cap">${capName}</legend><div class="seg">${o.values!.map((x) =>
        `<button type="button" aria-pressed="${v === x}" data-src="${src}" data-f="${f}" data-enum="${x}">${names[x] ?? x}</button>`).join("")}</div>${fe(f)}</fieldset>`);
    } else if (o.type === "levels") {
      const val = Array.isArray(v) ? (v as string[]).join(", ") : String(v ?? "");
      fields.push(`<label class="field" style="grid-column: 1 / -1"><span class="cap">${capName}</span><input class="input" id="${id}" data-src="${src}" data-f="${f}" data-kind="list" value="${esc(val)}" ${inv(f)} />
        <span class="hint">${effective(src, "provider") === "osm" ? "OpenStreetMap admin_level numbers 2–11, e.g. 4, 8" : "ADM1–ADM5, e.g. ADM1, ADM2"}</span>${fe(f)}</label>`);
    } else if (o.type === "tags") {
      const tags = (v as [string, string][]) ?? [];
      fields.push(`<div class="field" style="grid-column: 1 / -1"><span class="cap">${capName}</span><div class="chips">${tags.map(([k, x], i) =>
        `<span class="chip">${esc(k)} = ${esc(x)}<button type="button" data-src="${src}" data-tag-rm="${i}" aria-label="Remove ${esc(k)} = ${esc(x)}"><span class="ic">${icon("x")}</span></button></span>`).join("")}</div>
        <div class="tag-add" style="margin-top:8px"><label class="field"><span class="cap">Key</span><select class="select" id="tagk-${src}">${o.keys!.map((k) => `<option>${k}</option>`).join("")}</select></label>
        <label class="field"><span class="cap">Value</span><input class="input" id="tagv-${src}" placeholder="e.g. hospital, or *" /></label>
        <button class="btn" type="button" data-tag-add="${src}"><span class="ic">${icon("plus")}</span>Add</button></div>${fe(f)}</div>`);
    } else if (o.type === "multi") {
      const sel = new Set((v as string[]) ?? []);
      fields.push(`<fieldset class="field" style="grid-column: 1 / -1;border:0;padding:0;margin:0"><legend class="cap">${capName} · ${sel.size} of ${o.values!.length}</legend><div class="checks">${o.values!.map((x) =>
        `<label><input type="checkbox" class="check" data-src="${src}" data-multi="${f}" value="${x}" ${sel.has(x) ? "checked" : ""}/>${x.replace(/_/g, " ")}</label>`).join("")}</div>${fe(f)}</fieldset>`);
    }
  }
  parts.push(`<div class="opts-grid">${fields.join("")}</div>`);
  const snaps = S.plan?.[src]?.snapshots ?? [];
  parts.push(`<label class="field"><span class="cap">Pin a snapshot (use it instead of fetching)</span>
    <select class="select" data-pin="${src}" ${snaps.length ? "" : "disabled"}><option value="">Don't pin: follow the plan</option>${snaps.map((s) =>
      `<option value="${s.id}" ${S.pinned[src] === s.id ? "selected" : ""}>${s.id} · ${ageText(s.age_days)}${s.params_match ? "" : " · other options"}</option>`).join("")}</select>
    <span class="hint">${snaps.length ? `${snaps.length} snapshot${snaps.length > 1 ? "s" : ""} in the cache · fresh for ${S.plan?.[src]?.ttl_days} days` : "No snapshots of this source for this area yet"}</span></label>`);
  if (err.options) parts.push(fe("options"));
  return parts.join("");
}

function renderSources(): void {
  const body = $("sources-body");
  if (!S.specs.length) { body.innerHTML = `<p class="hint">Loading sources…</p>`; return; }
  const lock = running();
  body.innerHTML = S.specs.map((s, i) => {
    const st = rowState(s.source);
    const open = S.open.has(s.source);
    return `<div class="src ${S.included.has(s.source) ? "" : "excluded"}">
      <div class="src-line"><span class="src-no">${two(i)}</span>
        <input type="checkbox" class="check" data-include="${s.source}" ${S.included.has(s.source) ? "checked" : ""} aria-label="Include ${esc(s.label)}" ${lock ? "disabled" : ""}/>
        <span><span class="src-name">${esc(s.label)}</span><span class="src-sub">${sub(st.sub)}</span></span>
        ${st.word ? `<span class="stamp ${st.cls}">${st.word}</span>` : "<span></span>"}
        <button class="icon-btn" type="button" data-toggle="${s.source}" aria-expanded="${open}" aria-controls="opts-${s.source}" aria-label="${esc(s.label)} options" ${lock ? "disabled" : ""}><span class="ic" style="transform:rotate(${open ? 180 : 0}deg)">${icon("chevron")}</span></button></div>
      <div class="src-opts" id="opts-${s.source}" ${open && !lock ? "" : "hidden"}>${open ? optionsHtml(s.source) : ""}</div></div>`;
  }).join("") + (lock ? `<p class="hint" style="margin-top:8px">Inputs are locked while fetching.</p>` : "");
  const n = S.included.size;
  $("sources-sum").textContent = `${n} of ${S.specs.length} included`;
}

const srcBody = $("sources-body");
srcBody.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#lvl-reset")) { setLevel(null); return; }
  if (t.closest("#lvl-retry")) { schedulePlan(); return; }
  const tog = t.closest<HTMLElement>("[data-toggle]");
  if (tog) { const s = tog.dataset.toggle!; S.open.has(s) ? S.open.delete(s) : S.open.add(s); renderSources(); (document.querySelector(`[data-toggle="${s}"]`) as HTMLElement)?.focus(); return; }
  const en = t.closest<HTMLElement>("[data-enum]");
  if (en) { setOpt(en.dataset.src!, en.dataset.f!, en.dataset.enum); renderSources(); return; }
  const rm = t.closest<HTMLElement>("[data-tag-rm]");
  if (rm) {
    const src = rm.dataset.src!;
    const tags = [...((effective(src, "tags") as [string, string][]) ?? [])];
    tags.splice(Number(rm.dataset.tagRm), 1);
    setOpt(src, "tags", tags); renderSources(); return;
  }
  const add = t.closest<HTMLElement>("[data-tag-add]");
  if (add) {
    const src = add.dataset.tagAdd!;
    const k = (document.getElementById(`tagk-${src}`) as HTMLSelectElement).value;
    const v = (document.getElementById(`tagv-${src}`) as HTMLInputElement).value.trim();
    if (!v) { (document.getElementById(`tagv-${src}`) as HTMLInputElement).focus(); return; }
    setOpt(src, "tags", [...((effective(src, "tags") as [string, string][]) ?? []), [k, v]]); renderSources();
    (document.getElementById(`tagv-${src}`) as HTMLInputElement)?.focus();
    return;
  }
  const reset = t.closest<HTMLElement>("[data-reset]");
  if (reset) { delete S.overrides[reset.dataset.reset!]; schedulePlan(); renderSources(); announce("Options reset to the profile."); }
});
srcBody.addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.name === "lvl") { const [provider, level] = t.value.split("|"); setLevel({ provider, level }); return; }
  if (t.dataset.include) { t.checked ? S.included.add(t.dataset.include) : S.included.delete(t.dataset.include); persist(); renderSources(); renderManifest(); return; }
  if (t.dataset.multi) {
    const src = t.dataset.src!;
    const sel = [...srcBody.querySelectorAll<HTMLInputElement>(`input[data-multi][data-src="${src}"]:checked`)].map((x) => x.value);
    setOpt(src, t.dataset.multi, sel); return;
  }
  const pin = (e.target as HTMLElement).closest<HTMLSelectElement>("select[data-pin]");
  if (pin) { pin.value ? (S.pinned[pin.dataset.pin!] = pin.value) : delete S.pinned[pin.dataset.pin!]; persist(); renderSources(); renderManifest(); }
});
srcBody.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (!t.dataset.f || !t.dataset.kind) return;
  const v = t.dataset.kind === "list" ? t.value.split(",").map((x) => x.trim()).filter(Boolean) : t.value.trim();
  setOpt(t.dataset.src!, t.dataset.f, v);
});
// re-render source rows after the plan returns, without stealing focus from a field being typed in
const _renderSources = renderSources;
function renderSourcesKeepFocus(): void {
  const a = document.activeElement as HTMLElement | null;
  const id = a?.id, pos = (a as HTMLInputElement | null)?.selectionStart ?? null;
  _renderSources();
  if (id) { const n = document.getElementById(id) as HTMLInputElement | null; if (n) { n.focus(); if (pos !== null && "setSelectionRange" in n) try { n.setSelectionRange(pos, pos); } catch { /* not a text field */ } } }
}

// ── manifest: plan, progress, totals, fetch ──────────────────────────
function planSentence(): string {
  const inc = S.specs.filter((s) => S.included.has(s.source)).map((s) => s.source);
  if (!inc.length) return "No sources included.";
  if (!S.plan) return !S.validation?.ok ? "Set a name, a country and an area to see the plan."
    : S.mode === "snap" && S.snap && !S.snap.ok ? "No plan yet: the whole-district area is empty." : "Checking the cache…";
  const pinned = inc.filter((s) => S.pinned[s]).length;
  const rest = inc.filter((s) => !S.pinned[s]);
  if (S.refresh) return `Refresh is on: ${rest.length} will download${pinned ? `, ${pinned} pinned` : ""}.`;
  const reuse = rest.filter((s) => S.plan![s]?.decision === "reuse").length;
  const dl = rest.length - reuse;
  if (!dl && !pinned) return `All ${reuse} sources reuse the cache: instant.`;
  const bits = [reuse ? `${reuse} reuse the cache` : "", dl ? `${dl} will download` : "", pinned ? `${pinned} pinned` : ""].filter(Boolean);
  return `${inc.length} line${inc.length > 1 ? "s" : ""} · ${bits.join(" · ")}`;
}

function fetchBlockers(): string[] {
  const why: string[] = [];
  if (running()) return ["Fetching… inputs are locked until it finishes."];
  if (prepRunning()) return ["Preprocessing is running. Fetch is available again when it finishes."];
  if (!S.name.trim()) why.push("name");
  if (!S.iso3) why.push("country");
  if (!S.geom) why.push("area");
  if (why.length) return [`Missing: ${why.join(", ")}.`];
  if (S.validation && !S.validation.ok) return ["Fix the area first (see 1 · Area)."];
  if (S.levels?.status === "running") return ["Checking district levels…"];
  if (S.levels?.status === "failed") return ["No district level could be chosen (see the Districts source)."];
  if (S.mode === "snap") {
    if (S.snapping && !S.snap) return ["Snapping to whole districts…"];
    if (S.snapError) return ["The district choices can't be used (see 1 · Area)."];
    if (S.snap?.error?.code === "no_district_qualifies") return [`No district is at least ${pct(S.minShare)} inside the drawing: add districts, use a finer level, or draw a larger area.`];
    if (S.snap?.error) return ["Couldn't get the districts for the drawing (see 1 · Area)."];
    if (S.snap?.size_errors.length) return ["The snapped area is too large (see 1 · Area)."];
  }
  if (!S.included.size) return ["Include at least one source."];
  const bad = S.specs.filter((s) => S.included.has(s.source) && Object.keys(S.plan?.[s.source]?.errors ?? {}).length);
  if (bad.length) return [`${bad.length} source option${bad.length > 1 ? "s need" : " needs"} fixing: ${bad.map((s) => s.label.toLowerCase()).join(", ")}.`];
  if (!S.plan) return ["Checking the cache…"];
  return [];
}

// the backend's exception, said plainly first; the raw text stays below for whoever debugs it
function plainError(raw: string): string {
  if (/429|Too Many Requests|rate/i.test(raw)) return "The server is busy (rate limit). Wait a minute, then retry.";
  if (/timed? ?out|Timeout/i.test(raw)) return "The server took too long to answer. Retry, or try a smaller area.";
  if (/ConnectionError|ProxyError|Max retries|could not be reached|NameResolution|RemoteDisconnected|Connection (aborted|refused)/i.test(raw))
    return "Couldn't reach the data server: no network, or the connection was refused. Other sources are not affected.";
  if (/^HTTPError|status code|\b5\d\d\b/.test(raw)) return "The data server returned an error. Retry later.";
  return "This source failed. Other sources are not affected.";
}

function lineFor(row: JobRow | null, src: string, i: number): string {
  const name = esc(label(src));
  if (!row) {
    const st = rowState(src);
    const word = st.word || "Pending";
    return `<li class="line ${S.included.has(src) ? "" : "excluded"}"><span class="line-no">${two(i)}</span><span><span class="line-name">${name}</span><span class="line-sub">${sub(st.sub)}</span></span>
      <span class="line-right"><span class="stamp ${st.word ? st.cls : "muted"}">${word}</span></span></li>`;
  }
  const el = row.elapsed_s ?? 0;
  const map: Record<JobRow["status"], [string, string, string]> = {
    queued: ["Queued", "muted", "waiting for its turn"],
    running: ["Running", "carbon", `running · ${Math.round(el)}\u00a0s`],
    reused: ["Reused", "ok", `from cache · ${row.result?.snapshot_id ?? ""}`],
    done: ["Downloaded", "ok", `${row.result?.snapshot_id ?? ""} · ${Math.round(el)}\u00a0s`],
    failed: [row.attempts > 1 ? `Failed ×${row.attempts}` : "Failed", "bad", row.attempts > 1 ? `failed again (${row.attempts} tries)` : ""],
  };
  const [word, cls, subText] = map[row.status];
  const longest = Math.max(1, ...(S.job?.sources ?? []).map((r) => r.elapsed_s ?? 0));
  const bar = row.status === "running" || row.status === "done" ? `<span class="dur" aria-hidden="true"><i style="width:${Math.max(4, (el / longest) * 100)}%"></i></span>` : "";
  const glyph = row.status === "running" ? icon("clock") : row.status === "failed" ? icon("alert") : row.status === "queued" ? icon("queued") : icon("check");
  const retry = row.status === "failed" && !S.job?.running ? `<button class="btn btn-sm" type="button" data-retry="${src}"><span class="ic">${icon("retry")}</span>Retry</button>` : "";
  return `<li class="line"><span class="line-no">${two(i)}</span><span><span class="line-name">${name}</span>${subText ? `<span class="line-sub">${sub(subText)}</span>` : ""}
    ${row.error ? `<span class="line-err">${esc(plainError(row.error))}</span><details class="line-raw" data-keep="err-${src}"><summary>Error details</summary><code>${esc(row.error)}</code></details>` : ""}${bar}</span>
    <span class="line-right"><span class="stamp ${cls}" data-stamp="${src}:${row.status}:${row.attempts}"><span class="ic">${glyph}</span>${word}</span>${retry}</span></li>`;
}

function areaLine(): string {
  const a = S.job?.area;
  let word: string, cls: string, text: string, err = "", retryBtn = "", glyph = "";
  const snapMode = (a?.mode ?? S.mode) === "snap";
  if (a) {
    const n = a.included?.length ?? 0;
    const lv = a.level ? ` ${a.level.provider === "osm" ? `OSM ${a.level.level}` : a.level.level}` : "";
    const done = snapMode ? `snapped to ${n}${lv} district${n === 1 ? "" : "s"} · ${a.area_id} · ${fmtInt(a.km2 ?? 0)}\u00a0km²` : `the drawing as is · ${a.area_id}`;
    [word, cls, text, glyph] = {
      queued: ["Queued", "muted", "first: resolve the area", icon("queued")],
      running: ["Running", "carbon", snapMode ? "snapping to whole districts…" : "recording the free polygon…", icon("clock")],
      done: [snapMode ? "Snapped" : "Free", "ok", done, icon("check")],
      failed: ["Failed", "bad", "", icon("alert")],
    }[a.status] as [string, string, string, string];
    if (a.status === "failed" && a.error) {
      err = `<span class="line-err">${esc(plainError(a.error))} Nothing else was fetched.</span><details class="line-raw" data-keep="err-area"><summary>Error details</summary><code>${esc(a.error)}</code></details>`;
      if (!S.job?.running) retryBtn = `<button class="btn btn-sm" type="button" data-retry="area"><span class="ic">${icon("retry")}</span>Retry</button>`;
    }
  } else if (!snapMode) {
    [word, cls, text] = ["Free", "carbon", S.validation?.ok ? `the drawing as is · ${fmtInt(S.validation.km2 ?? 0)}\u00a0km²` : "set the area first"];
  } else if (S.snap?.ok) {
    const n = S.snap.districts.filter((d) => d.included).length;
    [word, cls, text] = ["Snap", "ok", `${n} whole district${n === 1 ? "" : "s"} · ${fmtInt(S.snap.km2 ?? 0)}\u00a0km² (drawn ${fmtInt(S.snap.drawn_km2)}\u00a0km²)`];
  } else if (S.snap?.error) {
    [word, cls, text] = S.snap.error.code === "no_district_qualifies" ? ["No district", "bad", `none is ${pct(S.minShare)} inside the drawing`] : ["Failed", "bad", "couldn't get the districts"];
  } else {
    [word, cls, text] = ["Pending", "muted", S.snapping ? "snapping to whole districts…" : "set the area first"];
  }
  return `<li class="line"><span class="line-no">00</span><span><span class="line-name">Area</span>${text ? `<span class="line-sub">${sub(text)}</span>` : ""}${err}</span>
    <span class="line-right"><span class="stamp ${cls}" data-stamp="area:${a?.status ?? word}">${glyph ? `<span class="ic">${glyph}</span>` : ""}${word}</span>${retryBtn}</span></li>`;
}

let lastStamps = new Set<string>();
function renderManifest(): void {
  const job = S.job;
  const rows = new Map(job?.sources.map((r) => [r.source, r]) ?? []);
  $("lines").innerHTML = areaLine() + S.specs.map((s, i) => lineFor(job ? rows.get(s.source) ?? null : null, s.source, i)).join("");
  // the signature move: a stamp lands once when its status changes
  const now = new Set<string>();
  $("lines").querySelectorAll<HTMLElement>("[data-stamp]").forEach((st) => {
    now.add(st.dataset.stamp!);
    if (lastStamps.size && !lastStamps.has(st.dataset.stamp!)) st.classList.add("fresh");
  });
  lastStamps = now;
  let totals = planSentence();
  if (job) {
    const c = job.counts;
    const n = job.sources.length;
    totals = job.running ? `Fetching: ${c.reused + c.done + c.failed} of ${n} finished` : `Finished: ${c.reused + c.done} of ${n} ready${c.failed ? ` · ${c.failed} failed` : ""}`;
  }
  $("totals").textContent = totals;
  const why = fetchBlockers();
  const btn = $<HTMLButtonElement>("fetch-btn");
  btn.disabled = why.length > 0;
  btn.textContent = job && !job.running ? "Fetch again" : "Fetch data";
  $("fetch-why").textContent = why[0] ?? "";
  $("fetch-why").hidden = !why.length;
  const sw = $("refresh");
  sw.setAttribute("aria-checked", String(S.refresh));
  (sw as HTMLButtonElement).disabled = running();
  const notes: string[] = [];
  if (S.jobError) notes.push(`<div class="note block job-note" role="alert"><span class="ic">${icon("alert")}</span><b>Fetch problem</b><p>${esc(S.jobError)}</p></div>`);
  if (job?.running) {
    const slow = job.sources.some((r) => r.status === "running" && (r.elapsed_s ?? 0) > 10);
    if (slow) notes.push(`<p class="hint">Large downloads can take over a minute (a transit zip can be 138 MB).</p>`);
    notes.push(`<div class="note info job-note"><span class="ic">${icon("info")}</span><b>No cancel</b><p>A download can't be stopped safely once it starts. You can leave this page: the fetch keeps running and this panel reconnects.</p></div>`);
  }
  if (job && !job.running && job.counts.failed > 1) notes.push(`<button class="btn btn-sm" type="button" id="retry-all"><span class="ic">${icon("retry")}</span>Retry ${job.counts.failed} failed</button>`);
  $("job-notes").innerHTML = notes.join("");
  $("no-cancel").hidden = !!job?.running;
}

$("refresh").addEventListener("click", () => { S.refresh = !S.refresh; persist(); renderSources(); renderManifest(); });
$("lines").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-retry]");
  if (b) retry([b.dataset.retry!]);
});
$("job-notes").addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("#retry-all")) retry(S.job!.sources.filter((r) => r.status === "failed").map((r) => r.source));
});

// ── collapsible result panels (right column): header bar always visible, state kept while the page is open ──
const panels: Record<string, boolean> = {};
const panelOpen = (k: string) => panels[k] ?? true;
function setPanel(k: string, open: boolean): void {
  panels[k] = open;
  const b = document.querySelector<HTMLElement>(`[data-panel="${k}"]`);
  b?.setAttribute("aria-expanded", String(open));
  document.getElementById(`rp-${k}`)?.classList.toggle("closed", !open);
}
function panelHtml(k: string, title: string, summary: string, body: string): string {
  const open = panelOpen(k);
  return `<h2 class="rp-head"><button type="button" class="rp-toggle" data-panel="${k}" aria-expanded="${open}" aria-controls="rp-${k}">
      <span class="ic">${icon("chevron")}</span><span class="rp-title">${title}</span>${summary ? `<span class="rp-sum">${summary}</span>` : ""}</button></h2>
    <div class="rp-body${open ? "" : " closed"}" id="rp-${k}"><div class="rp-inner"><div class="rp-pad">${body}</div></div></div>`;
}
$("manifest").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-panel]");
  if (b) setPanel(b.dataset.panel!, !panelOpen(b.dataset.panel!));
});

// ── preprocess: after a successful fetch, prepare the area for planning (leg.prep, server side) ──
const prepArea = (): string => S.job?.area?.area_id ?? (S.job && !S.job.running ? S.job.area_id : "");

function rememberFetched(j: Job): void {
  const id = j.area?.area_id ?? j.area_id;
  if (!id) return;
  const m = (S.fetched[id] ??= {});
  for (const r of j.sources) if ((r.status === "done" || r.status === "reused") && r.result) m[r.source] = r.result.snapshot_id;
}

/** Sources preprocessing needs that this area has no fetched (or cached, reusable) snapshot of. */
function prepMissing(): string[] {
  const id = prepArea();
  const have = S.fetched[id] ?? {};
  return PREP_NEEDS.filter((s) => !have[s] && S.plan?.[s]?.decision !== "reuse");
}

async function startPrep(): Promise<void> {
  const area_id = prepArea();
  if (!area_id || prepRunning()) return;
  S.prepStarting = true; S.prepError = ""; setPanel("fetch", false); panels.prep = true; renderPrep(); renderManifest();
  try {
    const r = await api.prep({ area_id, pinned: { ...(S.fetched[area_id] ?? {}) }, max_minutes: 120 });
    S.prep = { job_id: r.job_id, area_id, status: "queued", running: true, stage: null, stage_label: "", stage_index: 0, stages: 5,
      percent: 0, elapsed_s: 0, eta_s: null, error: null, warnings: [], output: null };
    announce("Preprocessing started.");
  } catch (e) {
    const err = e as ApiError;
    const busy = (err.detail as { detail?: { job_id?: string } })?.detail?.job_id;
    if (err.status === 409 && busy) {           // another run of preprocessing: attach to it
      S.prep = { job_id: busy, area_id, status: "running", running: true, stage: null, stage_label: "", stage_index: 0, stages: 5,
        percent: 0, elapsed_s: 0, eta_s: null, error: null, warnings: [], output: null };
      announce("Preprocessing is already running; following it.");
    } else {
      S.prepError = err.message;
    }
  }
  S.prepStarting = false;
  renderPrep(); renderManifest();
  if (S.prep && prepRunning()) pollPrep();
}

let prepTimer = 0;
let lastStage = "";
async function pollPrep(): Promise<void> {
  clearTimeout(prepTimer);
  if (!S.prep) return;
  try {
    const j = await api.prepJob(S.prep.job_id);
    if (j.stage && j.stage !== lastStage && j.status === "running") {
      lastStage = j.stage;
      announce(`Preprocessing step ${j.stage_index} of ${j.stages}: ${j.stage_label}.`);
    }
    S.prep = j;
    if (j.status === "done") { announce(`Preprocessing finished: ${fmtInt(j.output?.totals.cells ?? 0)} cells.`); lastStage = ""; panels.prep = true; loadPrepRuns(true); }
    if (j.status === "failed") { announce("Preprocessing failed. Retry is available."); lastStage = ""; }
  } catch (e) {
    S.prepError = e instanceof ApiError && e.status === 404 ? "This run is unknown: the server was restarted. Finished runs are listed under Earlier runs." : (e as Error).message;
    S.prep = null;
  }
  renderPrep(); renderManifest();
  if (S.prep && prepRunning()) prepTimer = window.setTimeout(pollPrep, 500);
}

async function loadPrepRuns(force = false): Promise<void> {
  const id = prepArea();
  if (!id || (!force && S.prepRunsFor === id)) return;
  try { S.prepRuns = (await api.prepRuns(id)).runs; S.prepRunsFor = id; } catch { S.prepRuns = []; }
  renderPrep(); renderAdvice();
  if (!S.advice.sets.length) loadAdviceSets();
}

const secs = (s: number) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

function prepSummary(o: PrepOutput, warnings: string[]): string {
  const t = o.totals;
  const share = t.population ? t.covered_population / t.population : 0;
  const files = Object.entries(o.files).map(([f, b]) => `<span class="mono">${esc(f)}</span><span>${size(b)}</span>`).join("");
  const notes = [
    ...warnings.map((w) => `<p class="quiet"><span class="ic">${icon("info")}</span>${esc(w)}</p>`),
    o.dropped_facilities ? `<p class="quiet"><span class="ic">${icon("info")}</span>${fmtInt(o.dropped_facilities)} existing facilit${o.dropped_facilities === 1 ? "y is" : "ies are"} too far from any populated cell and ${o.dropped_facilities === 1 ? "was" : "were"} left out.</p>` : "",
    o.unassigned?.cells ? `<p class="quiet"><span class="ic">${icon("info")}</span>${fmtInt(o.unassigned.cells)} cells (${fmtInt(o.unassigned.population)} people) are in no district.</p>` : "",
  ].join("");
  return `<dl class="prep-figs">
      <div><dt>Cells</dt><dd>${fmtInt(t.cells)}</dd></div>
      <div><dt>Districts</dt><dd>${fmtInt(t.districts)}</dd></div>
      <div><dt>Population</dt><dd>${fmtInt(t.population)}</dd></div>
      <div><dt>Within 2 h of a facility</dt><dd>${(share * 100).toFixed(1)}% <small>${fmtInt(t.covered_population)} people</small></dd></div>
      <div><dt>Existing facilities</dt><dd>${fmtInt(t.existing_facilities)}</dd></div>
      <div><dt>Planning year</dt><dd>${o.planning_year ?? "-"}</dd></div>
    </dl>${notes}
    <div class="files" style="margin:0">${files}</div>
    <p class="prep-time">Run <span class="mono">${esc(o.run_id)}</span></p>`;
}

function renderPrep(): void {
  const el = $("prep");
  const id = prepArea();
  el.hidden = !id && !S.prep;
  if (el.hidden) return;
  const p = S.prep && S.prep.area_id === id ? S.prep : null;
  const missing = prepMissing();
  const busyFetch = running();
  let body = "";
  if (p && (p.status === "running" || p.status === "queued")) {
    const pct = Math.max(0, Math.min(100, Math.round(p.percent)));
    body = `<div class="prep-bar" role="progressbar" aria-label="Preprocessing" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${pct}%, step ${p.stage_index} of ${p.stages}"><i style="width:${pct}%"></i></div>
      <p class="prep-step">${p.stage_index ? `Step ${p.stage_index} of ${p.stages} · ${esc(p.stage_label)}` : "Starting…"}</p>
      <p class="prep-time">${pct}% · ${secs(p.elapsed_s)} elapsed${p.eta_s != null ? ` · about ${secs(p.eta_s)} left` : ""}</p>`;
  } else if (p?.status === "failed") {
    body = `<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Preprocessing failed</b><p>${esc(prepPlain(p.error ?? ""))}</p>
      <details class="line-raw" data-keep="prep-err"><summary>Error details</summary><code>${esc(p.error ?? "")}</code></details>
      <div class="note-actions"><button class="btn btn-sm" type="button" id="prep-retry" ${busyFetch ? "disabled" : ""}><span class="ic">${icon("retry")}</span>Retry</button></div></div>`;
  } else if (p?.status === "done" && p.output) {
    body = prepSummary(p.output, p.warnings) + `<button class="btn btn-sm" type="button" id="prep-start" ${busyFetch || missing.length ? "disabled" : ""}>Prepare again</button>`;
  } else {
    const need = missing.map((s) => label(s).toLowerCase()).join(", ");
    const friction = missing.includes("friction");
    body = `<p class="hint">Builds the planning grid from the fetched data: people per cell, districts, walking times to existing facilities (up to 2 hours). This can take several minutes.</p>
      <button class="btn btn-primary btn-block" type="button" id="prep-start" ${missing.length || busyFetch ? "disabled" : ""} aria-describedby="prep-why">Prepare data for planning</button>
      <p class="why" id="prep-why">${busyFetch ? "Wait for the fetch to finish." : missing.length ? `Needs ${esc(need)}${friction ? ". Walking friction is needed to compute walking times" : ""}.` : ""}</p>
      ${friction && !busyFetch ? `<button class="btn btn-sm" type="button" id="prep-fetch-friction"><span class="ic">${icon("plus")}</span>Fetch walking friction</button>` : ""}
      ${S.prepError ? `<p class="field-error"><span class="ic">${icon("alert")}</span>${esc(S.prepError)}</p>` : ""}`;
  }
  const runs = S.prepRunsFor === id ? S.prepRuns.filter((r) => r.run_id !== p?.output?.run_id) : [];
  const earlier = runs.length ? `<details class="advanced" data-keep="prep-runs"><summary><span class="ic">${icon("chevron")}</span>Earlier runs (${runs.length})</summary>
      <ul class="runs">${runs.map((r) => `<li><span class="mono">${esc(r.run_id)}</span><span>${fmtInt(r.totals.cells)} cells</span>
        <span>${fmtInt(r.totals.population)} people · ${r.totals.population ? ((r.totals.covered_population / r.totals.population) * 100).toFixed(1) : "0"}% within 2 h</span><span>${fmtInt(r.totals.districts)} districts</span></li>`).join("")}</ul></details>` : "";
  const psum = p?.status === "done" && p.output ? `${fmtInt(p.output.totals.cells)} cells · done` : p?.status === "failed" ? "failed"
    : prepRunning() ? (p?.stage_index ? `step ${p.stage_index} of ${p.stages}` : "starting…") : missing.length ? `needs ${missing.map((x) => label(x).split(" (")[0].toLowerCase()).join(", ")}` : "ready";
  el.innerHTML = panelHtml("prep", "Preprocessing", psum, body + earlier);
}

function prepPlain(raw: string): string {
  if (/MemoryError/.test(raw)) return "The area is too large to prepare in memory. Draw a smaller area or use larger cells.";
  if (/FileNotFoundError|No snapshot/.test(raw)) return "Some fetched data is missing. Fetch the area again, then retry.";
  return raw.split("\n")[0];
}

$("prep").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#prep-start") || t.closest("#prep-retry")) { startPrep(); return; }
  if (t.closest("#prep-fetch-friction")) {
    S.included.add("friction"); persist(); renderSources();
    startFetch(["friction"]);
  }
});

// ── expert advice: automatic. An LLM writes one scoring function per advice, the checks decide which
// count; this screen only shows how each advice will be measured, so the user can rephrase. ──
const A = S.advice;
const ADVICE_STAGES: [string, string][] = [["reading", "Reading your advice"], ["sample_plans", "Making example plans"],
  ["writing_functions", "Writing scoring functions"], ["checking", "Checking them"], ["saving", "Saving"]];
const adviceRun = (): string => S.prep?.status === "done" && S.prep.area_id === prepArea() ? S.prep.output?.run_id ?? "" : (S.prepRunsFor === prepArea() ? S.prepRuns[0]?.run_id ?? "" : "");
const adviceRunning = () => A.starting || A.job?.status === "queued" || A.job?.status === "running";

/** The same reading rules as the server: one advice per line, # comments, list markers stripped; or a JSON list. */
function parseAdvice(name: string, text: string): { items: string[]; error: string } {
  try {
    let items: string[];
    if (/\.json$/i.test(name)) {
      const v = JSON.parse(text);
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return { items: [], error: "A .json advice file must be a list of strings." };
      items = v;
    } else {
      items = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, "").trim());
    }
    items = items.map((x) => x.trim()).filter(Boolean);
    if (!items.length) return { items, error: "No advice found in the file." };
    const dup = items.find((x, i) => items.indexOf(x) !== i);
    if (dup) return { items, error: `The same advice appears twice: “${dup}”.` };
    if (items.length > 50) return { items, error: `${items.length} advice lines: the limit is 50.` };
    return { items, error: "" };
  } catch (e) {
    return { items: [], error: `Not valid JSON (${(e as Error).message}).` };
  }
}

async function chooseAdviceFile(f: File): Promise<void> {
  if (!/\.(txt|json)$/i.test(f.name)) { A.file = { name: f.name, text: "", items: [], error: "Use a .txt file (one advice per line) or a .json list." }; renderAdvice(); return; }
  if (f.size > 64 * 1024) { A.file = { name: f.name, text: "", items: [], error: "The file is larger than 64 KB." }; renderAdvice(); return; }
  const text = await f.text();
  A.file = { name: f.name, text, ...parseAdvice(f.name, text) };
  renderAdvice();
  announce(A.file.error ? `${f.name}: ${A.file.error}` : `${f.name}: ${A.file.items.length} advice read.`);
}

function adviceErrorPlain(msg: string): string {
  if (/api key|ANTHROPIC/i.test(msg)) return "Add ANTHROPIC_API_KEY to .env and restart the server.";
  return msg;
}

async function startAdvice(filename: string, text: string): Promise<void> {
  const area_id = prepArea(), run_id = adviceRun();
  if (!area_id || !run_id || adviceRunning()) return;
  A.starting = true; A.error = ""; setPanel("fetch", false); setPanel("prep", false); panels.advice = true; renderAdvice();
  try {
    const r = await api.advice({ filename, text, area_id, run_id, budget: A.budget });
    A.jobId = r.job_id; A.sentText = text; A.runId = run_id; A.jobBudget = A.budget;
    A.job = { status: "queued", stage: null, stage_label: "", stage_index: 0, stages: 5, stage_done: 0, stage_total: 0, elapsed_s: 0, error: null, key: null, result: null };
    announce("Reading your advice.");
  } catch (e) {
    const err = e as ApiError;
    const busy = (err.detail as { detail?: { job_id?: string } })?.detail?.job_id;
    if (err.status === 409 && busy) { A.jobId = busy; A.job = { status: "running", stage: null, stage_label: "", stage_index: 0, stages: 5, stage_done: 0, stage_total: 0, elapsed_s: 0, error: null, key: null, result: null }; }
    else A.error = adviceErrorPlain(err.message);
  }
  A.starting = false;
  renderAdvice();
  if (A.job) pollAdvice();
}

let adviceTimer = 0, adviceStage = "";
async function pollAdvice(): Promise<void> {
  clearTimeout(adviceTimer);
  if (!A.jobId) return;
  try {
    const j = await api.adviceJob(A.jobId);
    if (j.stage && j.stage !== adviceStage && j.status === "running") { adviceStage = j.stage; announce(`Step ${j.stage_index} of ${j.stages}: ${j.stage_label}.`); }
    A.job = j;
    if (j.status === "done" && j.result) {
      A.result = j.result; A.editor = null; A.showUpload = false; adviceStage = ""; panels.advice = true; resetAdviceList();
      if (A.jobBudget) A.budgets[j.result.key] = A.jobBudget;
      const u = j.result.items.filter((i) => i.used).length;
      announce(`Advice read: ${u} of ${j.result.items.length} will be scored.`);
      loadAdviceSets();
    }
    if (j.status === "failed") { adviceStage = ""; announce("Reading the advice failed. Retry is available."); }
  } catch (e) {
    A.job = null; A.error = e instanceof ApiError && e.status === 404 ? "This job is unknown (the server restarted). Saved sets are under Earlier advice sets." : (e as Error).message;
  }
  renderAdvice();
  if (A.job && (A.job.status === "queued" || A.job.status === "running")) adviceTimer = window.setTimeout(pollAdvice, 500);
}

async function loadAdviceSets(): Promise<void> {
  try { A.sets = (await api.adviceSets()).sets; } catch { A.sets = []; }
  renderAdvice();
}

function adviceCounts(r: AdviceSet) {
  const n = r.items.length, used = r.items.filter((i) => i.used).length;
  const notMeasurable = r.items.filter((i) => !i.measurable).length;
  return { n, used, notMeasurable, failed: r.items.filter((i) => i.measurable && !i.used).length };
}

type AdviceFilter = "all" | "scored" | "nodata" | "rephrase";
const AL = { filter: "all" as AdviceFilter, q: "", open: new Set<number>(), all: false };
function resetAdviceList(): void { AL.filter = "all"; AL.q = ""; AL.open.clear(); AL.all = false; }
const adviceKind = (it: AdviceItem): Exclude<AdviceFilter, "all"> => (it.used ? "scored" : !it.measurable ? "nodata" : "rephrase");
const KIND_CHIP: Record<string, string> = {
  scored: `<span class="stamp ok">Scored</span>`,
  nodata: `<span class="stamp muted">Not scored — no data</span>`,
  rephrase: `<span class="stamp warn">Not scored — rephrase</span>`,
};

/** The expanded part of a row: built only for open rows, so long lists stay cheap. */
function adviceRowBody(it: AdviceItem, i: number, r: AdviceSet): string {
  const why = it.used ? "" : !it.measurable
    ? `<p class="adv-why">Needs data we don't have (e.g. roads). The planner still reads it.</p>`
    : `<p class="adv-why warn"><span class="ic">${icon("alert")}</span>We couldn't build a reliable measure${it.errors.length ? `: ${esc(it.errors.join("; "))}` : ""}. Rephrase it to include it.</p>`;
  const scores = Object.entries(it.sample_scores ?? {});
  let examples = "";
  if (it.used && scores.length) {
    const hi = scores.reduce((a, b) => (b[1] > a[1] ? b : a)), lo = scores.reduce((a, b) => (b[1] < a[1] ? b : a));
    examples = hi[1] === lo[1]
      ? `<p class="adv-same"><span class="ic">${icon("info")}</span>Every example plan gets the same score, so this advice may not tell plans apart. You may want to rephrase it.</p>`
      : `<dl class="adv-ex"><div><dt>Follows it</dt><dd>${esc(hi[0])} <b>${pct(hi[1])}</b></dd></div><div><dt>Breaks it</dt><dd>${esc(lo[0])} <b>${pct(lo[1])}</b></dd></div></dl>`;
  }
  const table = scores.length ? `<table class="adv-table"><thead><tr><th scope="col">Example plan</th><th scope="col" class="num">Score</th></tr></thead><tbody>${
    (r.sample_plans.length ? r.sample_plans : scores.map(([k]) => k)).map((lbl) => `<tr><td>${esc(lbl)}</td><td class="num">${it.sample_scores[lbl] != null ? pct(it.sample_scores[lbl]) : "-"}</td></tr>`).join("")}</tbody></table>` : "";
  const checks = [...it.errors.map((e) => `<li class="err">${esc(e)}</li>`), ...it.warnings.map((w) => `<li>${esc(w)}</li>`)].join("");
  return `<div class="adv-rowbody" id="adv-row-${i}">
    <p class="adv-text">“${esc(it.advice)}”</p>
    ${it.measurable ? `<p class="adv-cap">How we read it</p><p class="adv-read">${esc(it.interpretation)}</p>` : ""}
    ${why}${examples}
    <div class="adv-rowacts"><button class="link" type="button" data-rephrase="${i}">Rephrase</button></div>
    ${it.measurable ? `<details class="adv-more" data-keep="adv-${esc(r.key)}-${i}"><summary><span class="ic">${icon("chevron")}</span>Show details</summary>
      ${table}${checks ? `<ul class="adv-checks">${checks}</ul>` : ""}${it.code ? `<pre class="code adv-code">${esc(it.code)}</pre>` : ""}</details>` : ""}
  </div>`;
}

function adviceVisible(r: AdviceSet): number[] {
  const q = AL.q.trim().toLowerCase();
  return r.items.map((_, i) => i).filter((i) => {
    const it = r.items[i];
    if (AL.filter !== "all" && adviceKind(it) !== AL.filter) return false;
    return !q || it.advice.toLowerCase().includes(q) || (it.interpretation ?? "").toLowerCase().includes(q);
  });
}

function adviceListRows(r: AdviceSet): string {
  const vis = adviceVisible(r);
  if (!vis.length) return `<li class="adv-empty">No advice matches${AL.q ? ` “${esc(AL.q)}”` : ""}${AL.filter !== "all" ? " in this filter" : ""}.</li>`;
  return vis.map((i) => {
    const it = r.items[i], open = AL.open.has(i);
    return `<li class="adv-row ${adviceKind(it)}${open ? " open" : ""}">
      <button type="button" class="adv-rowhead" data-adv-row="${i}" aria-expanded="${open}" ${open ? `aria-controls="adv-row-${i}"` : ""}>
        <span class="adv-num">#${i + 1}</span><span class="adv-line">${esc(it.advice)}</span>${KIND_CHIP[adviceKind(it)]}</button>
      ${open ? adviceRowBody(it, i, r) : ""}</li>`;
  }).join("");
}

/** Re-render only the list (filter, search, expand): the search box keeps focus and the list keeps its scroll. */
function updateAdviceList(): void {
  const r = A.result, box = document.getElementById("adv-list");
  if (!r || !box) return;
  const top = box.scrollTop;
  box.innerHTML = adviceListRows(r);
  box.scrollTop = top;
  document.querySelectorAll<HTMLElement>("[data-adv-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.advFilter === AL.filter)));
  const n = adviceVisible(r).length;
  const cnt = document.getElementById("adv-shown");
  if (cnt) cnt.textContent = n === r.items.length ? "" : `${n} shown`;
}

function renderAdvice(): void {
  const el = $("advice");
  const id = prepArea();
  el.hidden = !id;
  if (el.hidden) { renderPlan(); return; }
  const run = adviceRun();
  const running = adviceRunning();
  const listTop = document.getElementById("adv-list")?.scrollTop ?? 0;
  const searching = document.activeElement?.id === "adv-search" ? (document.activeElement as HTMLInputElement).selectionStart : null;
  const asum = running ? "reading…" : A.job?.status === "failed" ? "failed" : A.result ? `${adviceCounts(A.result).used} of ${adviceCounts(A.result).n} scored` : run ? "upload a file" : "after preprocessing";
  const parts: string[] = [];
  if (!run) {
    parts.push(`<p class="hint">Available once preprocessing is done: advice is measured on the prepared area.</p>`);
  }
  // progress
  if (A.job && (A.job.status === "queued" || A.job.status === "running")) {
    const j = A.job;
    const idx = ADVICE_STAGES.findIndex(([k]) => k === j.stage);
    parts.push(`<ol class="adv-steps">${ADVICE_STAGES.map(([k, lbl], i) => {
      const st = i < idx ? "done" : i === idx ? "now" : "next";
      const extra = i === idx && k === "writing_functions" ? `<span class="adv-indet" role="progressbar" aria-label="Writing scoring functions" aria-valuetext="in progress"><i></i></span><span class="lvl-sub">usually under a minute</span>`
        : i === idx && k === "checking" && j.stage_total ? `<span class="lvl-sub">function ${Math.min(j.stage_done + 1, j.stage_total)} of ${j.stage_total}</span>` : "";
      return `<li class="${st}"><span class="ic">${icon(st === "done" ? "check" : st === "now" ? "clock" : "queued")}</span><span>${i === idx && j.stage_label ? esc(j.stage_label) : lbl}${extra}</span></li>`;
    }).join("")}</ol><p class="prep-time">${secs(j.elapsed_s)} elapsed${A.result ? " · the previous result stays below until this one is ready" : ""}</p>`);
  } else if (A.job?.status === "failed") {
    parts.push(`<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Couldn't read the advice</b><p>${esc(adviceErrorPlain(A.job.error ?? ""))}</p>
      ${A.job.error && adviceErrorPlain(A.job.error) !== A.job.error ? "" : `<details class="line-raw" data-keep="adv-err"><summary>Error details</summary><code>${esc(A.job.error ?? "")}</code></details>`}
      <div class="note-actions"><button class="btn btn-sm" type="button" id="adv-retry"><span class="ic">${icon("retry")}</span>Retry</button></div></div>`);
  }
  if (A.error) parts.push(`<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Couldn't start</b><p>${esc(A.error)}</p></div>`);
  // rephrase editor
  if (A.editor) {
    parts.push(`<div class="adv-editor"><label class="field"><span class="cap">Your advice, one per line${A.editor.line >= 0 ? ` · line ${A.editor.line + 1} selected` : ""}</span>
      <textarea class="textarea input" id="adv-edit" rows="9">${esc(A.editor.text)}</textarea></label>
      <p class="hint">Reading it again writes new scoring functions with the LLM: a new job, a few cents.</p>
      <div class="row-actions"><button class="btn btn-primary" type="button" id="adv-reread" ${running || !run ? "disabled" : ""}>Read again</button>
      <button class="btn btn-quiet" type="button" id="adv-cancel">Cancel</button></div></div>`);
  }
  // upload card
  if (run && !running && !A.editor && (!A.result || A.showUpload)) {
    const f = A.file;
    parts.push(`<div class="adv-drop" id="adv-drop">
      <p class="hint">A .txt file with one advice per line (# starts a comment), or a .json list of strings. The system writes one scoring function per advice and checks it; advice that passes is used right away.</p>
      <div class="row-actions" style="margin-top:0"><button class="btn" type="button" id="adv-choose"><span class="ic">${icon("upload")}</span>Choose file</button><span class="hint">or drop it here</span>
        <input type="file" id="adv-file" accept=".txt,.json,text/plain,application/json" hidden /></div>
      ${f ? `<p class="adv-fname"><b>${esc(f.name)}</b>${f.error ? "" : ` · ${f.items.length} advice`}</p>
        ${f.error ? `<p class="field-error"><span class="ic">${icon("alert")}</span>${esc(f.error)}</p>` : `<ol class="adv-preview">${f.items.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>`}` : ""}
      <label class="field"><span class="cap">Budget for the example plans</span><input class="input" id="adv-budget" inputmode="numeric" value="${A.budget}" /></label>
      <button class="btn btn-primary btn-block" type="button" id="adv-read" ${!f || f.error || !A.budget ? "disabled" : ""}>Read my advice</button></div>`);
  }
  // result
  if (A.result) {
    const r = A.result, c = adviceCounts(r);
    const summary = [`${c.used} of ${c.n} will be scored`, c.notMeasurable ? `${c.notMeasurable} can't be measured with our data` : "", c.failed ? `${c.failed} need${c.failed === 1 ? "s" : ""} rephrasing` : ""].filter(Boolean).join(" · ");
    parts.push(`<div class="adv-result${running ? " stale" : ""}">
      <h3 class="adv-title">How your advice will be measured</h3>
      <p class="prep-time">${esc(r.file)} · ${esc(when(r.created_at))} · ${esc(r.model)}</p>
      <div class="row-actions" style="margin-top:0"><button class="btn btn-sm" type="button" id="adv-rephrase-all" ${running ? "disabled" : ""}>Rephrase</button>
        <button class="btn btn-sm btn-quiet" type="button" id="adv-recheck" ${running || A.rechecking ? "disabled" : ""}>${A.rechecking ? "Checking…" : "Check again (no cost)"}</button>
        ${!A.showUpload && !running ? `<button class="link" type="button" id="adv-new">Use another file</button>` : ""}</div>
      <p class="adv-summary">${summary}</p>
      <div class="adv-listhead">
        <div class="adv-filters" role="group" aria-label="Show">${(["all", "scored", "nodata", "rephrase"] as AdviceFilter[]).map((k) => {
          const n = k === "all" ? c.n : k === "scored" ? c.used : k === "nodata" ? c.notMeasurable : c.failed;
          const lbl = { all: "All", scored: "Scored", nodata: "No data", rephrase: "Rephrase" }[k];
          return `<button type="button" class="adv-filter" data-adv-filter="${k}" aria-pressed="${AL.filter === k}" ${n || k === "all" ? "" : "disabled"}>${lbl} <b>${n}</b></button>`;
        }).join("")}</div>
        <div class="adv-tools"><label class="sr-only" for="adv-search">Search advice and how it was read</label>
          <input class="input" id="adv-search" type="search" placeholder="Search advice" value="${esc(AL.q)}" autocomplete="off" />
          <button class="btn btn-sm btn-quiet" type="button" id="adv-expand">Expand all</button><button class="btn btn-sm btn-quiet" type="button" id="adv-collapse">Collapse all</button>
          <span class="hint" id="adv-shown" aria-live="polite"></span></div>
      </div>
      <ol class="adv-list" id="adv-list" aria-label="Advice, in file order">${adviceListRows(r)}</ol></div>`);
  }
  if (run || A.result) parts.push(`<div class="adv-next"><button class="btn btn-block" type="button" id="adv-plan" ${planAdvice() ? "" : "disabled"} aria-describedby="adv-next-why">Continue to planning</button><p class="hint" id="adv-next-why">Advice never blocks planning: what isn't scored is still read by the planner.</p></div>`);
  const others = A.sets.filter((x) => x.key !== A.result?.key);
  if (others.length) parts.push(`<details class="advanced" data-keep="adv-sets"><summary><span class="ic">${icon("chevron")}</span>Earlier advice sets (${others.length})</summary>
    <ul class="runs">${others.map((x) => `<li><button class="link" type="button" data-adv-open="${esc(x.key)}">${esc(x.file)}</button><span>${esc(when(x.created_at))}</span>
      <span>${x.used} of ${x.advice} scored${x.not_measurable ? ` · ${x.not_measurable} not measurable` : ""}${x.failed ? ` · ${x.failed} to rephrase` : ""}</span><span></span></li>`).join("")}</ul></details>`);
  el.innerHTML = panelHtml("advice", "Advice", asum, parts.join(""));
  const lst = document.getElementById("adv-list");
  if (lst) lst.scrollTop = listTop;
  if (searching !== null) { const si = document.getElementById("adv-search") as HTMLInputElement | null; si?.focus(); si?.setSelectionRange(searching, searching); }
  // highlight the clicked line in the editor
  const ta = document.getElementById("adv-edit") as HTMLTextAreaElement | null;
  if (ta && A.editor && A.editor.line >= 0 && document.activeElement !== ta) {
    const lines = ta.value.split("\n");
    const start = lines.slice(0, A.editor.line).reduce((n, l) => n + l.length + 1, 0);
    ta.focus(); ta.setSelectionRange(start, start + (lines[A.editor.line]?.length ?? 0));
  }
  renderPlan();
}

function openEditor(line: number): void {
  const r = A.result;
  const text = A.sentText || (r ? r.items.map((i) => i.advice).join("\n") : "");
  // find the clicked advice in the sent text (it may carry list markers or comments)
  let ln = -1;
  if (r && line >= 0) ln = text.split("\n").findIndex((l) => l.includes(r.items[line].advice));
  A.editor = { text, line: ln };
  renderAdvice();
  if (ln < 0) (document.getElementById("adv-edit") as HTMLTextAreaElement | null)?.focus();
}

$("advice").addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#adv-choose")) { $<HTMLInputElement>("adv-file").click(); return; }
  if (t.closest("#adv-read") && A.file && !A.file.error) { startAdvice(A.file.name, A.file.text); return; }
  if (t.closest("#adv-retry")) { startAdvice(A.result?.file ?? A.file?.name ?? "advice.txt", A.sentText || A.file?.text || ""); return; }
  const rp = t.closest<HTMLElement>("[data-rephrase]");
  if (rp) { openEditor(Number(rp.dataset.rephrase)); return; }
  if (t.closest("#adv-rephrase-all")) { openEditor(-1); return; }
  if (t.closest("#adv-cancel")) { A.editor = null; renderAdvice(); return; }
  if (t.closest("#adv-reread")) {
    const text = (document.getElementById("adv-edit") as HTMLTextAreaElement).value;
    const name = A.result?.file ?? A.file?.name ?? "advice.txt";
    const check = parseAdvice(name, text);
    if (check.error) { A.error = check.error; renderAdvice(); return; }
    A.editor = { text, line: -1 }; startAdvice(name, text); A.editor = null; return;
  }
  if (t.closest("#adv-new")) { A.showUpload = true; renderAdvice(); return; }
  if (t.closest("#adv-plan")) { openPlanning(); return; }
  if (t.closest("#adv-recheck") && A.result) {
    A.rechecking = true; renderAdvice();
    try { A.result = await api.adviceRecheck(A.result.key); announce("Checked again."); } catch (err) { A.error = (err as Error).message; }
    A.rechecking = false; renderAdvice(); return;
  }
  const op = t.closest<HTMLElement>("[data-adv-open]");
  if (op) {
    try { A.result = await api.adviceSet(op.dataset.advOpen!); A.sentText = ""; A.editor = null; resetAdviceList(); announce(`Opened ${A.result.file}.`); } catch (err) { A.error = (err as Error).message; }
    renderAdvice();
  }
});
$("advice").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const row = t.closest<HTMLElement>("[data-adv-row]");
  if (row) {
    const i = Number(row.dataset.advRow);
    if (AL.open.has(i)) AL.open.delete(i);
    else { if (!AL.all) AL.open.clear(); AL.open.add(i); }   // one row at a time unless "Expand all"
    updateAdviceList();
    (document.querySelector(`[data-adv-row="${i}"]`) as HTMLElement | null)?.focus();
    return;
  }
  const f = t.closest<HTMLElement>("[data-adv-filter]");
  if (f) { AL.filter = f.dataset.advFilter as AdviceFilter; updateAdviceList(); return; }
  if (t.closest("#adv-expand") && A.result) { AL.all = true; adviceVisible(A.result).forEach((i) => AL.open.add(i)); updateAdviceList(); return; }
  if (t.closest("#adv-collapse")) { AL.all = false; AL.open.clear(); updateAdviceList(); }
});
$("advice").addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "adv-search") { AL.q = t.value; updateAdviceList(); }
});
$("advice").addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "adv-file" && t.files?.[0]) chooseAdviceFile(t.files[0]);
  if (t.id === "adv-budget") { const v = Math.round(Number(t.value)); A.budget = v >= 1 && v <= 1000 ? v : 0; renderAdvice(); }
});
$("advice").addEventListener("dragover", (e) => { if ((e as DragEvent).dataTransfer?.types.includes("Files")) { e.preventDefault(); document.getElementById("adv-drop")?.classList.add("over"); } });
$("advice").addEventListener("dragleave", () => document.getElementById("adv-drop")?.classList.remove("over"));
$("advice").addEventListener("drop", (e) => {
  const f = (e as DragEvent).dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault(); document.getElementById("adv-drop")?.classList.remove("over");
  chooseAdviceFile(f);
});

// ── planning: the paper's loop (Algorithm 1). Round 0 is the plain greedy placement; in each later round the
// model moves facilities between districts, GuidedGreedy places them, and a review feeds the next round. ──
const L = S.loop;
panels.how = false; // "How the algorithm got here" starts collapsed: the user scrolls down to it
const loopRunning = () => L.starting || (!!L.jobId && (!L.job || L.job.running || (L.job.status !== "done" && L.job.status !== "failed")));
const sameRun = (path: string | undefined, area: string, run: string) => !!path && path.replace(/\\/g, "/").replace(/\/+$/, "").endsWith(`/${area}/${run}`);
const signed = (x: number) => `${x < 0 ? "−" : "+"}${Math.abs(x).toFixed(1)}`;
const signedInt = (x: number) => (x ? `${x < 0 ? "−" : "+"}${fmtInt(Math.abs(x))}` : "0");
const score = (x: number | null | undefined) => (x == null ? "not scored" : x.toFixed(2));
const usd = (x: number) => `$${x.toFixed(4)}`;
const choiceText = (s: LoopSetting, v: unknown) => s.labels?.[String(v)] ?? String(v);
const modelName = (id: string) => { const s = L.options?.settings.find((x) => x.choices?.includes(id) && x.labels?.[id]); return s ? choiceText(s, id) : id; };

/** The advice set planning will use: the one on screen, when it was made for the current preprocessing run. */
function planAdvice(): { key: string; area_id: string; run_id: string } | null {
  const r = A.result, area_id = prepArea(), run_id = adviceRun();
  if (!r || !area_id || !run_id || adviceRunning() || !sameRun(r.prep_run, area_id, run_id)) return null;
  return { key: r.key, area_id, run_id };
}
function planLockReason(): string {
  if (planAdvice()) return "";
  if (!adviceRun()) return "Prepare the data, then read the expert advice.";
  if (adviceRunning()) return "The advice is being read.";
  if (A.result) return "The advice set on screen was made for another preprocessing run. Read it again for this run, or open a set made for it under Earlier advice sets.";
  return "Read the expert advice for this preprocessing run, or open an earlier advice set made for it.";
}

function openPlanning(): void {
  setPanel("advice", false); setPanel("plan", true);
  $("plan").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  ($("plan").querySelector<HTMLElement>("[data-setting], #plan-run:not(:disabled)"))?.focus({ preventScroll: true });
}

async function loadLoopOptions(): Promise<void> {
  try { L.options = await api.loopOptions(); } catch (e) { L.error = `Couldn't load the planning settings: ${(e as Error).message}`; }
  renderPlan();
}

/** Defaults from the server, then the budget the advice was read with (once per advice set, when known). */
function loopValues(): void {
  for (const s of L.options?.settings ?? []) if (!(s.key in L.values)) L.values[s.key] = String(s.default);
  const ad = planAdvice();
  if (!ad || L.budgetFor === ad.key) return;
  L.budgetFor = ad.key;
  const b = A.budgets[ad.key];
  if (b && L.options?.settings.some((s) => s.key === "budget")) L.values.budget = String(b);
}

function settingValue(s: LoopSetting): { value: number | string | null; error: string } {
  const raw = (L.values[s.key] ?? "").trim();
  if (s.type === "choice") return (s.choices ?? []).includes(raw) ? { value: raw, error: "" } : { value: null, error: "Pick one of the options." };
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return { value: null, error: "Enter a number." };
  if (s.type === "int" && !Number.isInteger(n)) return { value: null, error: "Enter a whole number." };
  if ((s.min != null && n < s.min) || (s.max != null && n > s.max)) return { value: null, error: rangeText(s, "Use a value") + "." };
  return { value: n, error: "" };
}
function rangeText(s: LoopSetting, lead = ""): string {
  const r = s.min != null && s.max != null ? `from ${s.min} to ${s.max}` : s.min != null ? `of at least ${s.min}` : s.max != null ? `of at most ${s.max}` : "";
  return r ? `${lead} ${r}`.trim() : "";
}
const isPaper = (s: LoopSetting) => s.paper != null && (s.type === "choice" ? L.values[s.key] === String(s.paper) : Number(L.values[s.key]) === Number(s.paper));

function settingField(s: LoopSetting, locked: boolean): string {
  const v = L.values[s.key] ?? "", { error } = settingValue(s), id = `plan-f-${s.key}`;
  const showErr = !!error && !locked;
  const paper = s.paper == null ? "" : `<span class="pf-paper${isPaper(s) ? " match" : ""}">paper: ${esc(s.type === "choice" ? choiceText(s, s.paper) : s.paper)}</span>`;
  const control = s.type === "choice"
    ? `<select class="input select" id="${id}" data-setting="${esc(s.key)}" aria-describedby="${id}-h" ${locked ? "disabled" : ""}>${(s.choices ?? []).map((c) =>
      `<option value="${esc(c)}" ${c === v ? "selected" : ""}>${esc(choiceText(s, c))}</option>`).join("")}</select>`
    : `<input class="input" id="${id}" data-setting="${esc(s.key)}" inputmode="${s.type === "int" ? "numeric" : "decimal"}" value="${esc(v)}" autocomplete="off"
        aria-describedby="${id}-h${showErr ? ` ${id}-e` : ""}" ${showErr ? 'aria-invalid="true"' : ""} ${locked ? "disabled" : ""} />`;
  const range = s.type === "choice" ? "" : rangeText(s, "Allowed:");
  return `<div class="pf-row${s.type === "choice" ? " wide" : ""}"><div class="pf-head"><label class="pf-name" for="${id}">${esc(s.label)}</label>${paper}</div>${control}
    <p class="pf-help" id="${id}-h">${esc(s.help)}${range ? ` <span class="nowrap">${esc(range)}.</span>` : ""}</p>
    ${showErr ? `<p class="field-error" id="${id}-e"><span class="ic">${icon("alert")}</span>${esc(error)}</p>` : ""}</div>`;
}

async function startLoop(): Promise<void> {
  const ad = planAdvice(), opts = L.options;
  if (!ad || !opts || loopRunning()) return;
  const settings: Record<string, unknown> = {};
  for (const s of opts.settings) {
    const v = settingValue(s);
    if (v.error) return;
    settings[s.key] = v.value;
  }
  L.starting = true; L.error = ""; L.note = ""; L.jobId = ""; L.job = null; L.run = null; L.selected = null; L.settingsOpen = false;
  setPanel("fetch", false); setPanel("prep", false); setPanel("advice", false); panels.plan = true;
  planMap(); renderPlan();
  try {
    L.jobId = (await api.loop({ area_id: ad.area_id, run_id: ad.run_id, advice_key: ad.key, settings })).job_id;
    announce("Planning started.");
  } catch (e) {
    const err = e as ApiError;
    const busy = (err.detail as { detail?: { job_id?: string } })?.detail?.job_id;
    if (err.status === 409 && busy) { L.jobId = busy; announce("A planning run is already going; following it."); }
    else L.error = err.message;
  }
  L.starting = false;
  renderPlan();
  if (L.jobId) pollLoop();
}

let loopTimer = 0, loopStage = "";
async function pollLoop(): Promise<void> {
  clearTimeout(loopTimer);
  if (!L.jobId) return;
  try {
    const j = await api.loopJob(L.jobId);
    const was = L.job?.status;
    if (j.running && j.stage && `${j.round}:${j.stage}` !== loopStage) { loopStage = `${j.round}:${j.stage}`; announce(`Round ${j.round} of ${j.rounds}: ${j.stage_label}.`); }
    L.job = j; L.error = "";
    if (j.run) L.run = j.run;
    if (!j.running && j.status === "done" && was !== "done") {
      loopStage = ""; panels.plan = true;
      const f = L.run?.final;
      announce(f ? `Planning finished: ${fmtInt(f.coverage)} people newly within reach, ${signed(f.vs_greedy_pct)}% against greedy.` : "Planning finished.");
      planMap(true); loadLoopRuns(true);
    } else if (!j.running && j.status === "failed" && was !== "failed") {
      loopStage = ""; announce("Planning failed."); loadLoopRuns(true);
    } else planMap();
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      // the server restarted: the job is gone, its rounds are saved; show the newest saved run instead
      L.jobId = ""; L.job = null;
      L.note = "This run is no longer followed: the server was restarted. Showing the newest saved run.";
      await loadLoopRuns(true);
      if (L.runs[0]) await openLoopRun(L.runs[0].area_id, L.runs[0].run_id);
    } else L.error = `Lost contact with the server: ${(e as Error).message} Still trying.`;
  }
  renderPlan();
  if (L.jobId && loopRunning()) loopTimer = window.setTimeout(pollLoop, 1000);
}

async function loadLoopRuns(force = false): Promise<void> {
  const area = prepArea(), run = adviceRun(), k = `${area}/${run}`;
  if (!area || !run || (!force && L.runsFor === k)) return;
  if (L.runsFor !== k) L.runs = [];
  L.runsFor = k;
  try { L.runs = (await api.loopRuns(area, run)).runs; } catch { L.runs = []; }
  renderPlan();
}

async function openLoopRun(area: string, runId: string): Promise<void> {
  try {
    L.run = await api.loopRun(area, runId); L.selected = null; L.error = ""; panels.plan = true;
    planMap(true);
    announce(`Showing planning run ${runId}.`);
  } catch (e) { L.error = (e as Error).message; }
  renderPlan();
}

/** The map: the final answer's sites (or the selected round's) as green pins, plus existing facilities and the greedy start. */
let mapped = "";
function planMap(fit = false): void {
  const r = L.run;
  const round = r && L.selected != null ? r.rounds.find((x) => x.round === L.selected) ?? null : null;
  const sites = round ? round.sites : r?.final?.sites ?? [];
  const key = r ? `${r.area_id}/${r.run_id}:${r.status}:${L.selected}:${r.rounds.length > 0}` : "";
  if (key !== mapped || fit) {
    mapped = key;
    map.setPlan(r ? { sites, title: round ? `New facility (round ${round.round})` : "New facility", existing: r.existing, greedy: r.greedy?.sites ?? [] } : null);
    if (fit && sites.length) map.fitPoints(sites);
    renderLayersPanel();
  }
  const chip = $("round-chip");
  chip.hidden = !round;
  if (round) chip.innerHTML = `<span>Showing round ${round.round}</span><button type="button" class="chip-x" id="round-chip-x" aria-label="${r?.final ? "Back to the final answer" : "Stop showing this round"}"><span class="ic">${icon("x")}</span></button>`;
}
$("round-chip").addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("#round-chip-x")) return;
  L.selected = null; planMap(); renderPlanHow();
  announce(L.run?.final ? "Showing the final answer on the map." : "Round hidden from the map.");
});

/** innerHTML re-renders replace controls: put focus (and a text field's caret) back where it was. */
function keepFocusIn(el: HTMLElement, render: () => void): void {
  const a = document.activeElement as HTMLInputElement | null;
  const inside = !!a && el.contains(a);
  const key = inside ? (["id", "data-round", "data-loop-run", "data-copy-prompt"].map((k) => [k, a!.getAttribute(k)] as const).find(([, v]) => v) ?? null) : null;
  const caret = inside && a instanceof HTMLInputElement ? [a.selectionStart, a.selectionEnd] : null;
  const scrolls = [...el.querySelectorAll<HTMLElement>("[data-scroll]")].map((x) => [x.dataset.scroll!, x.scrollTop] as const);
  render();
  for (const [k, top] of scrolls) { const x = el.querySelector<HTMLElement>(`[data-scroll="${k}"]`); if (x) x.scrollTop = top; }
  if (!key || document.activeElement !== document.body) return;
  const [k, v] = key;
  const next = el.querySelector<HTMLInputElement>(k === "id" ? `#${CSS.escape(v!)}` : `[${k}="${CSS.escape(v!)}"]`);
  if (!next || next.disabled) return;
  next.focus({ preventScroll: true });
  if (caret && caret[0] != null && next instanceof HTMLInputElement) next.setSelectionRange(caret[0], caret[1]);
}

function planResult(r: RunView): string {
  const f = r.final, sm = r.summary, c = r.config;
  const head = `<h3 class="adv-title">Result</h3><p class="prep-time">Run <span class="mono">${esc(r.run_id)}</span> · ${esc(modelName(c.model))} · ${fmtInt(c.budget)} new facilities · ${fmtInt(c.rounds)} rounds</p>`;
  if (!f) return `<div class="plan-result">${head}<p class="hint">${r.status === "running" ? "The result appears after the last round. Rounds show in “How the algorithm got here” below as they finish."
    : "This run stopped before its last round, so it has no final answer. Its rounds are below."}</p></div>`;
  const best = sm && sm.best_round !== f.round ? ` · best round: ${sm.best_round}` : "";
  return `<div class="plan-result">${head}
    <dl class="prep-figs plan-figs">
      <div class="wide"><dt>People newly within reach</dt><dd>${fmtInt(f.coverage)} <small>${f.coverage_pct.toFixed(1)}% of those not covered today</small></dd></div>
      <div><dt>vs greedy (round 0)</dt><dd class="${f.vs_greedy_pct < 0 ? "neg" : ""}">${signed(f.vs_greedy_pct)}%</dd></div>
      <div><dt>Advice score</dt><dd>${f.alignment.toFixed(2)}</dd></div>
    </dl>
    <p class="plan-final">Final answer: round ${f.round} (${esc(f.rule)})${best}</p>
    <table class="adv-table plan-scores"><thead><tr><th scope="col">Advice</th><th scope="col" class="num">Score</th></tr></thead>
      <tbody>${c.advice.map((t, i) => `<tr><td>${esc(t)}</td><td class="num${f.scores[i] == null ? " none" : ""}">${score(f.scores[i])}</td></tr>`).join("")}</tbody></table>
    ${sm ? `<p class="prep-time">${fmtInt(sm.llm_calls)} model call${sm.llm_calls === 1 ? "" : "s"} · ${fmtInt(sm.tokens.input)} input + ${fmtInt(sm.tokens.output)} output tokens · ${usd(sm.cost_usd_estimate)} estimated cost</p>` : ""}
  </div>`;
}

function renderPlan(): void {
  const el = $("plan"), id = prepArea();
  if (L.run && L.run.area_id !== id && !loopRunning()) { L.run = null; L.selected = null; planMap(); }
  el.hidden = !id;
  if (el.hidden) { renderPlanHow(); return; }
  loadLoopRuns();   // once per preprocessing run
  loopValues();
  const lock = planLockReason(), busy = loopRunning(), j = L.job, opts = L.options;
  const locked = !!lock || busy;
  const parts: string[] = [];
  if (lock) parts.push(`<div class="note info"><span class="ic">${icon("info")}</span><b>Available once the advice is ready</b><p>${esc(lock)}</p></div>`);
  // settings, built from the server's list
  const open = L.settingsOpen ?? !L.run;
  const anyPaper = !!opts?.settings.some((s) => s.paper != null);
  parts.push(`<details class="plan-set${lock ? " locked" : ""}" id="plan-settings" ${open ? "open" : ""}><summary><span class="ic">${icon("chevron")}</span>Settings</summary>
    ${opts ? `<div class="plan-set-top"><p class="hint">“paper” marks the value the paper uses, where it states one.</p>
      ${anyPaper ? `<button class="btn btn-sm btn-quiet" type="button" id="plan-paper" ${locked ? "disabled" : ""}>Use the paper's settings</button>` : ""}</div>
      <div class="plan-form">${opts.settings.map((s) => settingField(s, locked)).join("")}</div>` : `<p class="hint">${L.error ? "" : "Loading the settings…"}</p>`}</details>`);
  // run
  const bad = opts ? opts.settings.filter((s) => settingValue(s).error) : [];
  const why = lock ? "" : busy ? "A run is going. Wait for it to finish." : !opts ? "" : bad.length ? `Fix ${bad.map((s) => s.label).join(", ")} first.` : "";
  parts.push(`<button class="btn btn-primary btn-block" type="button" id="plan-run" ${lock || busy || !opts || bad.length ? "disabled" : ""} aria-describedby="plan-why">${busy ? "Planning…" : "Run planning"}</button>
    ${why ? `<p class="why" id="plan-why">${esc(why)}</p>` : `<p class="why" id="plan-why" hidden></p>`}
    ${L.error ? `<p class="field-error" role="alert"><span class="ic">${icon("alert")}</span>${esc(L.error)}</p>` : ""}
    <p class="hint">Nothing can be cancelled: a run goes on until its last round.</p>`);
  // progress
  if (busy) {
    const n = j?.rounds ?? 0, i = j?.round ?? 0, p = n ? Math.round((100 * i) / n) : 0;
    parts.push(`<div class="prep-bar" role="progressbar" aria-label="Planning" aria-valuemin="0" aria-valuemax="${n}" aria-valuenow="${i}" aria-valuetext="Round ${i} of ${n}"><i style="width:${p}%"></i></div>
      <p class="prep-step">${j ? `Round ${i} of ${n} · ${esc(j.stage_label || "Starting…")} · ${secs(j.elapsed_s)}` : "Starting…"}</p>`);
  } else if (j?.status === "failed") {
    parts.push(`<div class="note block" role="alert"><span class="ic">${icon("alert")}</span><b>Planning failed</b><p>${esc((j.error ?? "").split("\n")[0])}</p>
      ${j.run ? `<p>The rounds that finished are saved and shown below.</p>` : ""}</div>`);
  }
  if (L.note) parts.push(`<p class="quiet"><span class="ic">${icon("info")}</span>${esc(L.note)}</p>`);
  if (L.run) parts.push(planResult(L.run));
  // earlier runs of this preprocessing run, newest first
  const runs = L.runsFor === `${id}/${adviceRun()}` ? L.runs : [];
  if (runs.length) parts.push(`<details class="advanced" data-keep="plan-runs"><summary><span class="ic">${icon("chevron")}</span>Earlier runs (${runs.length})</summary>
    <ul class="plan-runs">${runs.map((x) => {
      const shown = L.run?.run_id === x.run_id && L.run.area_id === x.area_id;
      return `<li><button type="button" data-loop-run="${esc(x.run_id)}" data-area="${esc(x.area_id)}" ${busy ? "disabled" : ""} ${shown ? 'aria-current="true"' : ""}>
        <span class="pr-run-top"><span class="mono">${esc(x.run_id)}</span>${shown ? `<span class="hint">shown</span>` : ""}<span class="stamp ${x.status === "done" ? "ok" : "muted"}">${x.status === "done" ? "Done" : "Incomplete"}</span></span>
        <span class="pr-run-sub">${fmtInt(x.budget)} new facilities · ${fmtInt(x.rounds)} rounds · ${esc(modelName(x.model))}</span>
        ${x.status === "done" && x.coverage_pct != null ? `<span class="pr-run-sub">${x.coverage_pct.toFixed(1)}% of those not covered · <span class="${(x.vs_greedy_pct ?? 0) < 0 ? "neg" : ""}">${signed(x.vs_greedy_pct ?? 0)}% vs greedy</span> · score ${score(x.alignment)} · ${usd(x.cost_usd_estimate ?? 0)}</span>` : ""}
      </button></li>`;
    }).join("")}</ul></details>`);
  const f = L.run?.final;
  const psum = busy ? (j ? `round ${j.round} of ${j.rounds}` : "starting…") : j?.status === "failed" ? "failed"
    : f ? `${fmtInt(f.coverage)} reached · ${signed(f.vs_greedy_pct)}% vs greedy` : lock ? "after the advice" : "ready";
  keepFocusIn(el, () => { el.innerHTML = panelHtml("plan", "Planning", psum, parts.join("")); });
  renderPlanHow();
}

$("plan").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("#plan-run")) { startLoop(); return; }
  if (t.closest("#plan-paper") && L.options) {
    const set = L.options.settings.filter((s) => s.paper != null);
    for (const s of set) L.values[s.key] = String(s.paper);
    renderPlan();
    announce(`Set ${set.map((s) => `${s.label} to ${choiceText(s, s.paper)}`).join(", ")}.`);
    return;
  }
  const r = t.closest<HTMLElement>("[data-loop-run]");
  if (r && !loopRunning()) openLoopRun(r.dataset.area!, r.dataset.loopRun!);
});
$("plan").addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.setting && t.tagName === "INPUT") { L.values[t.dataset.setting] = t.value; renderPlan(); }
});
$("plan").addEventListener("change", (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.setting && t.tagName === "SELECT") { L.values[t.dataset.setting] = t.value; renderPlan(); }
});
$("plan").addEventListener("toggle", (e) => {
  const d = e.target as HTMLDetailsElement;
  if (d.id === "plan-settings") L.settingsOpen = d.open;
}, true);

// ── "How the algorithm got here": one row per round; a selected round opens its detail and shows on the map ──
function movedText(m: LoopRound["moved"]): string {
  if (!m) return "greedy start";
  if (!m.from.length && !m.to.length) return "no change";
  const part = (xs: DistrictN[], sign: string) => xs.map((x) => `${esc(x.district)} ${sign}${x.n}`).join(", ");
  return `${part(m.from, "−")} → ${part(m.to, "+")}`;
}

function roundRow(r: RunView, x: LoopRound): string {
  const sel = L.selected === x.round, fin = r.final?.round === x.round, best = r.summary?.best_round === x.round;
  const marks = [fin ? `<span class="stamp carbon">Final</span>` : "", best ? `<span class="stamp">Best</span>` : "",
    Object.keys(x.placed_differently ?? {}).length ? `<span class="stamp warn">Placed differently</span>` : "",
    x.attempts.length > 1 ? `<span class="stamp muted">Asked again</span>` : "",
    x.repairs.length ? `<span class="stamp warn">Repaired</span>` : ""].join("");
  return `<li class="pr${sel ? " open" : ""}${fin ? " final" : ""}">
    <button type="button" class="pr-head" data-round="${x.round}" aria-expanded="${sel}" ${sel ? `aria-controls="pr-body-${x.round}"` : ""}>
      <span class="pr-no"><span class="sr-only">Round </span>${x.round}</span>
      <span class="pr-moved">${movedText(x.moved)}</span>
      <span class="pr-fig"><span class="sr-only">, people reached </span>${fmtInt(x.coverage)}</span>
      <span class="pr-fig"><span class="sr-only">, change against the previous round </span>${x.coverage_change == null ? "—" : signedInt(x.coverage_change)}</span>
      <span class="pr-fig${x.vs_greedy_pct < 0 ? " neg" : ""}"><span class="sr-only">, against greedy </span>${x.round === 0 ? "—" : `${signed(x.vs_greedy_pct)}%`}</span>
      <span class="pr-fig"><span class="sr-only">, advice score </span>${x.alignment.toFixed(2)}</span>
      ${marks ? `<span class="pr-flags">${marks}</span>` : ""}
    </button>${sel ? roundDetail(r, x) : ""}</li>`;
}

function roundDetail(r: RunView, x: LoopRound): string {
  const prev = r.rounds.find((y) => y.round === x.round - 1) ?? null;
  // districts this round touches first (file order kept within each group), then the rest
  const all = r.config.districts?.length ? r.config.districts : Object.keys(x.placed);
  const touched = (d: string) => !!(x.asked[d] || x.placed[d] || (prev && (prev.placed[d] ?? 0) !== (x.placed[d] ?? 0)));
  const names = [...all.filter(touched), ...all.filter((d) => !touched(d))];
  const firstRest = all.filter(touched).length;
  let diffs = 0;
  const rows = names.map((d, i) => {
    const asked = x.asked[d] ?? 0, placed = x.placed[d] ?? 0, change = prev ? placed - (prev.placed[d] ?? 0) : null;
    const after = x.per_district[d]?.coverage_after_pct, diff = asked !== placed;
    if (diff) diffs++;
    const cls = [diff ? "diff" : "", i === firstRest && i > 0 ? "rest" : ""].filter(Boolean).join(" ");
    return `<tr${cls ? ` class="${cls}"` : ""}><th scope="row">${esc(d)}${diff ? `<span class="sr-only"> (placed differently)</span>` : ""}</th><td class="num">${asked}</td><td class="num">${placed}</td>
      <td class="num">${change == null ? "—" : signedInt(change)}</td><td class="num">${after == null ? "—" : `${after.toFixed(1)}%`}</td></tr>`;
  }).join("");
  const alloc = (a: Record<string, number>) => Object.entries(a).filter(([, n]) => n).map(([d, n]) => `${esc(d)} ${n}`).join(" · ") || "no facilities";
  const pr = Array.isArray(x.prompts) ? {} as { planner?: string; review?: string } : x.prompts;
  const viewer = (k: "planner" | "review", title: string) => pr[k] ? `<details class="adv-more" data-keep="pp-${esc(r.run_id)}-${x.round}-${k}"><summary><span class="ic">${icon("chevron")}</span>${title}</summary>
      <div class="pr-prompt-tools"><button class="btn btn-sm btn-quiet" type="button" data-copy-prompt="${k}"><span class="ic">${icon("copy")}</span>Copy</button></div>
      <pre class="code pr-prompt" tabindex="0" data-scroll="prompt-${k}">${esc(pr[k])}</pre></details>` : "";
  const spent = [x.tokens ? `${fmtInt(x.tokens.input)} input + ${fmtInt(x.tokens.output)} output tokens` : "", x.seconds != null ? `${x.seconds.toFixed(1)} s` : ""].filter(Boolean).join(" · ");
  return `<div class="pr-body" id="pr-body-${x.round}">
    ${x.round === 0 ? `<p class="hint">Round 0 is the plain greedy placement, with no model call. Every later round starts from the one before.</p>` : ""}
    <p class="adv-cap">Allocation</p><p class="hint">Districts with new facilities in this round or the one before come first.</p>
    <div class="pr-alloc" data-scroll="alloc"><table class="adv-table"><thead><tr><th scope="col">District</th><th scope="col" class="num">Asked</th><th scope="col" class="num">Placed</th>
      <th scope="col" class="num">vs prev.</th><th scope="col" class="num">Coverage after</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${diffs ? `<p class="quiet"><span class="ic">${icon("info")}</span>Tinted rows: placed differently from what the model asked.</p>` : ""}
    <p class="adv-cap">Advice scores</p>
    <table class="adv-table plan-scores"><tbody>${r.config.advice.map((t, i) => `<tr><td>${esc(t)}</td><td class="num${x.scores[i] == null ? " none" : ""}">${score(x.scores[i])}</td></tr>`).join("")}</tbody></table>
    ${x.feedback ? `<p class="adv-cap">Review of this round</p><p class="pr-review">${esc(x.feedback)}</p>
      ${x.feedback_note ? `<p class="quiet"><span class="ic">${icon("info")}</span>${esc(x.feedback_note)}</p>` : ""}
      <p class="hint">The model reads this review in the next round.</p>` : ""}
    ${x.attempts.length > 1 ? `<p class="adv-cap">Attempts</p><ol class="pr-attempts">${x.attempts.map((a) => `<li><span>${alloc(a.allocation)}</span>${a.errors.length
      ? `<ul class="adv-checks">${a.errors.map((er) => `<li class="err">${esc(er)}</li>`).join("")}</ul>` : `<span class="pr-used">used</span>`}</li>`).join("")}</ol>` : ""}
    ${x.repairs.length ? `<p class="adv-cap">Repairs</p><ul class="adv-checks">${x.repairs.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
    ${viewer("planner", "Prompt sent to the model")}${viewer("review", "Review prompt")}
    ${x.round > 0 && !pr.planner && !pr.review ? `<p class="hint">The prompts weren't saved for this run.</p>` : ""}
    ${spent ? `<p class="prep-time">${spent}</p>` : ""}
  </div>`;
}

let howSig = "";
function renderPlanHow(): void {
  const el = $("plan-how"), r = L.run;
  el.hidden = !r || $("plan").hidden;
  if (!r || el.hidden) { howSig = ""; return; }
  const sig = `${r.area_id}/${r.run_id}|${r.status}|${r.rounds.length}|${L.selected}`;
  if (sig === howSig) return;   // polls repeat the same run: only re-render when a round lands
  howSig = sig;
  const last = r.rounds[r.rounds.length - 1]?.round ?? 0;
  const sum = r.status === "running" ? `live · ${r.rounds.length ? `round ${last} done` : "starting"}` : r.rounds.length ? `rounds 0–${last}` : "no rounds";
  const body = r.rounds.length ? `<p class="hint">Round 0 is the plain greedy placement. In every later round the model moves facilities between districts and GuidedGreedy places them. Select a round to see it on the map.</p>
    <div class="pr-cols" aria-hidden="true"><span>#</span><span class="pr-moved">Moved (from → to)</span><span>People reached</span><span>vs prev. round</span><span>vs greedy</span><span>Advice score</span></div>
    <ol class="plan-rounds" aria-label="Rounds">${r.rounds.map((x) => roundRow(r, x)).join("")}</ol>`
    : `<p class="hint">Round 0 (the greedy start) shows here when it is done.</p>`;
  keepFocusIn(el, () => { el.innerHTML = panelHtml("how", "How the algorithm got here", sum, body); });
}

$("plan-how").addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  const row = t.closest<HTMLElement>("[data-round]");
  if (row) {
    const n = Number(row.dataset.round);
    L.selected = L.selected === n ? null : n;
    planMap(); renderPlanHow();
    announce(L.selected == null ? (L.run?.final ? "Showing the final answer on the map." : "Round hidden from the map.") : `Showing round ${n} on the map.`);
    return;
  }
  const c = t.closest<HTMLElement>("[data-copy-prompt]");
  const x = L.run?.rounds.find((y) => y.round === L.selected);
  if (c && x && !Array.isArray(x.prompts)) {
    try { await navigator.clipboard.writeText(x.prompts[c.dataset.copyPrompt as "planner" | "review"] ?? ""); announce("Prompt copied."); } catch { announce("Couldn't copy: select the prompt text instead."); }
  }
});

async function startFetch(only?: string[]): Promise<void> {
  const a = areaIn();
  if (!a || fetchBlockers().length) return;
  S.starting = true; S.jobError = ""; renderAll();
  const sources = only ?? S.specs.map((s) => s.source).filter((s) => S.included.has(s));
  const options = Object.fromEntries(Object.entries(S.overrides).filter(([s]) => sources.includes(s)));
  const pinned = Object.fromEntries(Object.entries(S.pinned).filter(([s]) => sources.includes(s)));
  try {
    const r = await api.fetch({ area: a, area_mode: areaMode(), level_override: S.levelOverride, sources, refresh: S.refresh, pinned, options });
    lastStamps = new Set();
    S.job = { job_id: r.job_id, area_id: (S.mode === "snap" ? S.snap?.area_id : S.validation?.area_id) ?? "", running: true, refresh: S.refresh, pinned, counts: { queued: sources.length, running: 0, reused: 0, done: 0, failed: 0 },
      sources: sources.map((s) => ({ source: s, status: "queued", attempts: 0, error: null, result: null })) };
    persist();
    announce(`Fetch started: ${sources.length} sources.`);
    poll();
  } catch (e) {
    S.jobError = (e as ApiError).message;
  }
  S.starting = false;
  renderAll();
}
$("fetch-btn").addEventListener("click", () => startFetch());

async function retry(sources: string[]): Promise<void> {
  if (!S.job) return;
  for (const s of sources) {
    try { S.job = await api.retry(S.job.job_id, s); } catch (e) { S.jobError = (e as Error).message; }
    if (S.job?.running) break; // one at a time: the rest stay failed with their Retry
  }
  renderAll();
  poll();
}

let pollTimer = 0;
let announcedDone = new Set<string>();
async function poll(): Promise<void> {
  clearTimeout(pollTimer);
  if (!S.job) return;
  try {
    const j = await api.job(S.job.job_id);
    for (const r of j.sources) {
      const key = `${r.source}:${r.status}:${r.attempts}`;
      if (["reused", "done", "failed"].includes(r.status) && !announcedDone.has(key)) {
        announcedDone.add(key);
        announce(r.status === "failed" ? `${label(r.source)} failed. ${plainError(r.error ?? "")} Retry available.` : `${label(r.source)} ${r.status === "reused" ? "reused from cache" : "downloaded"}.`);
      }
    }
    const wasRunning = S.job.running;
    S.job = j;
    if (wasRunning && !j.running) {
      panels.fetch = true; // a new result opens expanded
      announce(`Fetch finished: ${j.counts.reused + j.counts.done} ready, ${j.counts.failed} failed.`);
      rememberFetched(j);
      loadLayers(); refreshSaved(); loadPlan(); loadPrepRuns();
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      S.jobError = "This fetch was interrupted (the server restarted). Snapshots that finished are saved: fetch again and they are reused.";
      S.job = null; persist();
    } else S.jobError = (e as Error).message;
  }
  renderAll();
  if (S.job?.running) pollTimer = window.setTimeout(poll, 700);
}

// ── results: dockets ─────────────────────────────────────────────────
function summaryText(src: string, s: Record<string, unknown>): string {
  const n = (k: string) => fmtInt(Number(s[k] ?? 0));
  if (src === "worldpop") return `${n("total_population")} people`;
  if (src === "boundaries") {
    const units = (s.units ?? {}) as Record<string, number>;
    return `${n("districts")} district${s.districts === 1 ? "" : "s"} · ${Object.entries(units).map(([k, v]) => `${v} ${k}`).join(", ")}`;
  }
  if (src === "osm_facilities") return `${n("facilities")} facilities`;
  if (src === "osm_roads") return `${n("ways")} road segments`;
  if (src === "gtfs") return `${n("feeds")} feed${s.feeds === 1 ? "" : "s"}${Number(s.skipped_over_limit) ? ` · ${s.skipped_over_limit} skipped over the limit` : ""}`;
  if (src === "friction") {
    const res = Number(s.res_deg ?? 0);
    return `${n("valid_pixels")} of ${n("pixels")} pixels with data${res ? ` · ~${(res * 111).toFixed(1)} km cells` : ""}`;
  }
  if (src === "public_facilities") return s.facilities != null ? `${n("facilities")} public facilities` : String(s.note ?? s.reason ?? "no facilities");
  // any other source: its summary as readable "key: value" pairs, never raw JSON
  return Object.entries(s).map(([k, v]) => `${k.replace(/_/g, " ")}: ${typeof v === "number" ? fmtInt(v) : typeof v === "object" ? "…" : v}`).join(" · ");
}
const size = (b: number) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e3).toFixed(1)} KB`);
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

function renderDockets(): void {
  const rows = (S.job?.sources ?? []).filter((r) => r.result);
  if (!rows.length) { $("dockets").innerHTML = ""; $("dockets").classList.remove("rpanel"); return; }
  $("dockets").classList.add("rpanel");
  const all = S.job?.sources.length ?? rows.length;
  const ok = (S.job?.sources ?? []).filter((r) => r.status === "done" || r.status === "reused").length;
  $("dockets").innerHTML = panelHtml("fetch", "Fetch", S.job?.running ? "fetching…" : `${ok} of ${all} source${all === 1 ? "" : "s"} ok`, rows.map((r) => {
    const res = r.result!;
    const files = Object.entries(res.files).map(([f, b]) => `<span class="mono">${esc(f)}</span><span>${size(b ?? 0)}</span>`).join("");
    const no = two(S.specs.findIndex((s) => s.source === r.source));
    return `<article class="docket"><div class="docket-head"><span class="line-no">${no}</span><h3>${esc(label(r.source))}</h3><span class="stamp ok">${r.status === "reused" ? "Reused" : "Downloaded"}</span></div>
      <p class="docket-sum">${esc(summaryText(r.source, res.summary))}</p>
      <dl class="kv"><dt>Snapshot</dt><dd class="mono">${esc(res.snapshot_id)}</dd><dt>Fetched</dt><dd>${esc(when(res.fetched_at))}</dd><dt>Folder</dt><dd class="mono">${esc(res.path)}</dd></dl>
      <div class="files">${files}</div>
      ${r.source === "osm_facilities" && S.facilities.length ? facilityList() : ""}
      <div class="row-actions"><button class="btn btn-sm" type="button" data-manifest="${r.source}">View manifest</button><button class="btn btn-sm btn-quiet" type="button" data-copy="${esc(res.path)}"><span class="ic">${icon("copy")}</span>Copy path</button></div></article>`;
  }).join(""));
}
$("dockets").addEventListener("toggle", (e) => {
  if ((e.target as HTMLElement).classList.contains("fac-list")) S.facListOpen = (e.target as HTMLDetailsElement).open;
}, true);

function facilityList(): string {
  const name = (f: GeoJSON.Feature) => { const n = f.properties?.name; return n && n !== "null" ? String(n) : "Unnamed facility"; };
  const kind = (f: GeoJSON.Feature) => [f.properties?.amenity, f.properties?.healthcare].filter((x) => x && x !== "null").join(" · ");
  const rows = [...S.facilities].sort((a, b) => name(a).localeCompare(name(b)));
  return `<details class="fac-list" ${S.facListOpen ? "open" : ""}><summary><span class="ic">${icon("chevron")}</span>List the ${rows.length} facilities</summary><ul>${rows.map((f) =>
    `<li><button type="button" data-fac="${S.facilities.indexOf(f)}"><span>${esc(name(f))}</span><span class="src-sub">${esc(kind(f))}</span></button></li>`).join("")}</ul></details>`;
}

$("dockets").addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  const fac = t.closest<HTMLElement>("[data-fac]");
  if (fac) { const f = S.facilities[Number(fac.dataset.fac)]; if (f) { map.showFacility(f); announce(`Showing ${f.properties?.name ?? "facility"} on the map.`); } return; }
  const m = t.closest<HTMLElement>("[data-manifest]");
  if (m) openManifest(m.dataset.manifest!, m);
  const c = t.closest<HTMLElement>("[data-copy]");
  if (c) { try { await navigator.clipboard.writeText(c.dataset.copy!); announce("Path copied."); } catch { announce("Couldn't copy: select the path text instead."); } }
});

async function openManifest(src: string, from: HTMLElement): Promise<void> {
  const r = S.job?.sources.find((x) => x.source === src)?.result;
  if (!r || !S.job) return;
  try {
    const json = await api.file(S.job.area_id, src, r.snapshot_id, "manifest.json");
    S.drawer = { title: `manifest.json · ${label(src)}`, path: `${r.path}/manifest.json`, json: JSON.stringify(json, null, 2), from };
  } catch (e) {
    S.drawer = { title: `manifest.json · ${label(src)}`, path: r.path, json: (e as Error).message, from };
  }
  const d = $("drawer");
  $("drawer-title").textContent = S.drawer.title;
  $("drawer-path").textContent = S.drawer.path;
  $("drawer-code").textContent = S.drawer.json;
  d.hidden = false;
  $("drawer-close").focus();
}
function closeDrawer(): void {
  $("drawer").hidden = true;
  S.drawer?.from?.focus();
  S.drawer = null;
}
$("drawer-close").addEventListener("click", closeDrawer);
$("drawer").addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
$("drawer-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(S.drawer?.json ?? ""); announce("Manifest copied."); } catch { announce("Couldn't copy."); }
});

// ── map layers ───────────────────────────────────────────────────────
async function loadLayers(): Promise<void> {
  const job = S.job;
  if (!job) return;
  const get = async (src: string, file: string) => {
    const r = job.sources.find((x) => x.source === src)?.result;
    if (!r || !(file in r.files)) return null;
    try { return (await api.file(job.area_id, src, r.snapshot_id, file)) as GeoJSON.FeatureCollection; } catch { return null; }
  };
  const [d, f1, f2] = await Promise.all([get("boundaries", "districts.geojson"), get("osm_facilities", "facilities.geojson"),
    get("public_facilities", "facilities.geojson")]);
  const f: GeoJSON.FeatureCollection | null = f1 || f2 ? { type: "FeatureCollection", features: [...(f1?.features ?? []), ...(f2?.features ?? [])] } : null;
  S.layers = { districts: d?.features.length ?? 0, facilities: f?.features.length ?? 0, hasDistricts: !!d, hasFacilities: !!f };
  S.facilities = (f?.features ?? []).filter((x) => x.geometry?.type === "Point") as GeoJSON.Feature<GeoJSON.Point>[];
  renderDockets();
  // snap mode already labels each district (with its share): the fetched layer stays unlabelled there
  await map.setDistricts(d, job.area?.mode === "free", job.area?.mode !== "snap");
  await map.setFacilities(f);
  map.fitArea();
  renderLayersPanel();
  $("map-summary").textContent = `Layers loaded: ${S.layers.districts} districts, ${S.layers.facilities} facilities.`;
}

const legend = {
  area: `<svg width="26" height="14" aria-hidden="true"><line x1="1" y1="7" x2="25" y2="7" style="stroke:var(--ink)" stroke-width="2.4" stroke-dasharray="5 3"/></svg>`,
  districts: `<svg width="26" height="14" aria-hidden="true"><rect x="2" y="2" width="22" height="10" style="fill:var(--carbon-soft);stroke:var(--ink)" stroke-width="2"/></svg>`,
  snap: `<svg width="26" height="14" aria-hidden="true"><defs><pattern id="lg-h" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" style="stroke:var(--carbon)" stroke-width="1.4"/></pattern></defs><rect x="2" y="2" width="22" height="10" fill="url(#lg-h)" style="stroke:var(--ink)" stroke-width="2.5"/></svg>`,
  full: `<svg width="26" height="14" aria-hidden="true"><rect x="2" y="2" width="22" height="10" fill="url(#lg-h)" style="stroke:var(--ink)" stroke-width="2"/></svg>`,
  partial: `<svg width="26" height="14" aria-hidden="true"><rect x="2" y="2" width="22" height="10" fill="none" style="stroke:var(--ink)" stroke-width="2" stroke-dasharray="3 2"/></svg>`,
  facilities: `<svg width="26" height="14" aria-hidden="true"><rect x="9" y="3" width="8" height="8" transform="rotate(45 13 7)" style="fill:var(--ink)" stroke="#fff"/></svg>`,
  pin: `<svg width="26" height="14" aria-hidden="true"><path d="M13 13.5 9.3 8.4A4.6 4.6 0 1 1 16.7 8.4Z" style="fill:var(--ok)" stroke="#fff" stroke-width="1.2"/><circle cx="13" cy="5.6" r="1.6" fill="#fff"/></svg>`,
  ring: `<svg width="26" height="14" aria-hidden="true"><circle cx="13" cy="7" r="5" fill="none" style="stroke:var(--ink-3)" stroke-width="2"/></svg>`,
};
const planOn: Record<PlanLayer, boolean> = { new: true, existing: true, greedy: false };
const layerOn = { area: true, districts: true, facilities: true, snap: true };
function renderLayersPanel(): void {
  const p = $("map-layers");
  p.hidden = false; // always there: it also holds the base-map switch
  const row = (k: keyof typeof layerOn, text: string, enabled: boolean, why: string) =>
    `<label class="layer"><input type="checkbox" class="check" data-layer="${k}" ${layerOn[k] ? "checked" : ""} ${enabled ? "" : "disabled"}/>${legend[k]}<span>${text}${enabled ? "" : `<span class="src-sub">${why}</span>`}</span></label>`;
  const clipOk = S.street && !!S.geom;
  const base = `<div class="layer-group"><label class="layer-switch"><button class="switch" role="switch" type="button" id="street-toggle" aria-checked="${S.street}" ${S.streetBusy || map.failed ? "disabled" : ""}><span></span></button>
      <span>Street map, dimmed${S.streetBusy ? " · loading…" : ""}</span></label>
    <label class="layer layer-sub"><input type="checkbox" class="check" id="street-clip" ${S.streetClip ? "checked" : ""} ${clipOk ? "" : "disabled"}/><span></span><span>Only inside the area${clipOk ? "" : `<span class="src-sub">${S.street ? "draw an area first" : "turn the street map on"}</span>`}</span></label>
    ${S.streetError ? `<p class="layer-note" role="status">${esc(S.streetError)}</p>` : ""}</div>`;
  const free = S.job?.area?.mode === "free" && S.layers.hasDistricts;
  const freeLegend = free ? `<div class="layer"><span></span>${legend.full}<span>Fully covered: advice applies (hatched, solid edge)</span></div>
    <div class="layer"><span></span>${legend.partial}<span>Partial: advice not applied (dashed edge, no fill)</span></div>` : "";
  p.innerHTML = `<h3>Layers</h3>${row("area", "Drawing (dashed line)", !!S.geom, "draw an area")}
    ${row("districts", `Districts${S.layers.hasDistricts ? ` · ${S.layers.districts}` : ""} (outline, named)`, S.layers.hasDistricts, "fetch districts to see them")}
    ${freeLegend}
    ${row("snap", "Whole districts: included (hatched) · not (dotted) · snapped outline (solid)", S.mode === "snap" && !!S.snap?.districts.length, S.mode === "snap" ? "draw an area to see them" : "only in whole-district mode")}
    ${row("facilities", `Facilities${S.layers.hasFacilities ? ` · ${S.layers.facilities}` : ""} (diamonds; circles = clusters)`, S.layers.hasFacilities, "fetch facilities to see them")}${planLayers()}${base}`;
}
function planLayers(): string {
  const r = S.loop.run;
  if (!r) return "";
  const n = (S.loop.selected != null ? r.rounds.find((x) => x.round === S.loop.selected)?.sites : r.final?.sites)?.length ?? 0;
  const prow = (k: PlanLayer, svg: string, text: string) =>
    `<label class="layer"><input type="checkbox" class="check" data-plan-layer="${k}" ${planOn[k] ? "checked" : ""}/>${svg}<span>${text}</span></label>`;
  return `<div class="layer-group"><p class="layer-cap">Planning${S.loop.selected != null ? ` · round ${S.loop.selected}` : ""}</p>
    ${prow("new", legend.pin, `New · ${n} (green pins, chosen by the algorithm)`)}
    ${prow("existing", legend.facilities, `Existing · ${r.existing.length} (diamonds)`)}
    ${prow("greedy", legend.ring, "Show greedy start (round 0) (grey rings)")}</div>`;
}
async function setStreet(on: boolean): Promise<void> {
  S.streetBusy = true; S.streetError = ""; renderLayersPanel();
  try {
    await map.setStreet(on); // same map, same camera: the view does not move
    S.street = on;
    announce(on ? "Street map on, dimmed under the data." : "Street map off.");
  } catch (e) {
    S.street = false; S.streetError = (e as Error).message;
  }
  S.streetBusy = false;
  try { localStorage.setItem("leg-street", JSON.stringify({ on: S.street, clip: S.streetClip })); } catch { /* per-viewer convenience only */ }
  renderLayersPanel();
  document.getElementById("street-toggle")?.focus();
}
$("map-layers").addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("#street-toggle")) setStreet(!S.street);
});
$("map-layers").addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "street-clip") {
    S.streetClip = t.checked; map.setStreetClip(t.checked);
    try { localStorage.setItem("leg-street", JSON.stringify({ on: S.street, clip: S.streetClip })); } catch { /* ignore */ }
    announce(t.checked ? "Street map shown only inside the area." : "Street map shown everywhere, dimmed.");
    return;
  }
  const pk = t.dataset.planLayer as PlanLayer | undefined;
  if (pk) { planOn[pk] = t.checked; map.setPlanVisible(pk, t.checked); return; }
  const k = t.dataset.layer as keyof typeof layerOn;
  if (!k) return;
  layerOn[k] = t.checked;
  map.setVisible(k, t.checked);
});

// ── saved areas + tabs ───────────────────────────────────────────────
async function refreshSaved(): Promise<void> {
  try { S.saved = await api.areas(); } catch { S.saved = []; }
  renderSaved();
}
function renderSaved(): void {
  $("saved-count").textContent = String(S.saved.length);
  const q = $<HTMLInputElement>("saved-filter").value.trim().toLowerCase();
  const rows = S.saved.filter((a) => !q || `${a.name} ${a.iso3} ${a.area_id}`.toLowerCase().includes(q));
  $("saved-list").innerHTML = rows.length ? rows.map((a) => {
    const n = Object.keys(a.sources).length;
    const age = a.newest_fetched_at ? ageText((Date.now() - Date.parse(a.newest_fetched_at)) / 864e5) : "";
    return `<li><button type="button" data-area="${esc(a.area_id)}"><span class="saved-name">${esc(a.name)} · ${esc(a.iso3)}</span>
      <span class="saved-meta mono">${esc(a.area_id)}</span><span class="saved-meta">${a.mode ? `<span class="stamp ${a.mode === "snap" ? "ok" : "warn"}">${a.mode === "snap" ? "Whole districts" : "Free polygon"}</span> · ` : ""}${a.km2 ? `${fmtInt(a.km2)} km² · ` : ""}${n} of ${S.specs.length} sources · newest ${age}</span></button></li>`;
  }).join("") : `<li class="saved-empty">${S.saved.length ? "No saved area matches the filter." : "Areas you fetch are saved in the cache and listed here."}</li>`;
}
$("saved-filter").addEventListener("input", renderSaved);
$("saved-list").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-area]");
  const a = S.saved.find((x) => x.area_id === b?.dataset.area);
  if (!a || running()) return;
  S.name = a.name; $<HTMLInputElement>("area-name").value = a.name;
  S.nameAuto = false; S.countryAuto = false;
  S.overrides = {}; S.pinned = {}; S.refresh = false; S.job = null; S.jobError = "";
  S.layers = { districts: 0, facilities: 0, hasDistricts: false, hasFacilities: false };
  map.setDistricts(null); map.setFacilities(null);
  pickCountry(a.iso3, false);
  // reopen as it was made: the drawing (not the snapped outline), the mode, the rule and the user's choices
  S.mode = a.mode === "free" ? "free" : "snap";
  S.minShare = a.min_share ?? 0.5; $<HTMLInputElement>("min-share").value = String(S.minShare);
  S.include = new Set(a.include ?? []); S.exclude = new Set(a.exclude ?? []);
  S.levelOverride = a.level_override ?? null;
  renderMode();
  S.geom = (a.drawn_geojson?.geometry ?? a.geojson.geometry) as Geo;
  renderLayersPanel();
  await map.setArea(S.geom, true);
  S.shares = map.failed ? [] : map.countryShares(S.geom).map((c) => ({ ...c, iso3: NE_TO_ISO[c.iso3] ?? c.iso3 })).filter((c) => c.share >= 0.01);
  renderDetect();
  selectTab("new");
  announce(`Opened ${a.name}, ${a.area_id}.`);
  onAreaChanged();
});

function selectTab(which: "new" | "saved"): void {
  for (const t of ["new", "saved"] as const) {
    const tab = $(`tab-${t}`);
    tab.setAttribute("aria-selected", String(t === which));
    tab.tabIndex = t === which ? 0 : -1;
    $(`panel-${t}`).hidden = t !== which;
  }
}
$("tab-new").addEventListener("click", () => selectTab("new"));
$("tab-saved").addEventListener("click", () => { selectTab("saved"); refreshSaved(); });
document.querySelector(".tabs")!.addEventListener("keydown", (e) => {
  const k = (e as KeyboardEvent).key;
  if (k !== "ArrowLeft" && k !== "ArrowRight") return;
  const next = $("tab-new").getAttribute("aria-selected") === "true" ? "saved" : "new";
  selectTab(next); $(`tab-${next}`).focus(); if (next === "saved") refreshSaved();
});

// section collapse
document.querySelectorAll<HTMLButtonElement>(".sec-toggle").forEach((b) => b.addEventListener("click", () => {
  const open = b.getAttribute("aria-expanded") !== "true";
  b.setAttribute("aria-expanded", String(open));
  $(b.getAttribute("aria-controls")!).hidden = !open;
}));

// lock inputs during a fetch
function renderLock(): void {
  const lock = running();
  document.querySelectorAll<HTMLInputElement | HTMLButtonElement>("#area-body input, #area-body button, #profile-body button").forEach((el) => {
    if (lock) { if (!el.disabled) { el.disabled = true; el.dataset.locked = "1"; } } else if (el.dataset.locked) { el.disabled = false; delete el.dataset.locked; }
  });
  if (lock && currentTool) map.setTool(null);
}

// innerHTML re-renders replace buttons; put keyboard focus back on the same control (or its row)
function keepFocus(render: () => void): void {
  const a = document.activeElement as HTMLElement | null;
  const attrs = ["data-retry", "data-manifest", "data-copy", "data-fac", "id"];
  const key = a && attrs.map((k) => [k, a.getAttribute(k)] as const).find(([, v]) => v);
  render();
  if (!key || document.activeElement !== document.body) return;
  const [k, v] = key;
  const sel = k === "id" ? `#${CSS.escape(v!)}` : `[${k}="${CSS.escape(v!)}"]`;
  const next = document.querySelector<HTMLElement>(sel) ?? (k === "data-retry" ? document.querySelector<HTMLElement>(`[data-stamp^="${v}:"]`)?.closest<HTMLElement>(".line") ?? null : null);
  if (next) { if (!next.matches("button, input, select, a")) next.tabIndex = -1; next.focus(); }
}

function renderAll(): void {
  renderPrep();
  renderAdvice();
  renderMode();
  renderSnap();
  renderReadout();
  renderProfile();
  renderSourcesKeepFocus();
  keepFocus(renderManifest);
  keepFocus(renderDockets);
  renderTools();
  renderHint();
  renderLayersPanel();
  renderLock();
}

// ── disclosures survive re-renders: panels are rebuilt on every poll, so remember which are open ──
const openKeys = new Set<string>();
document.addEventListener("toggle", (e) => {
  const d = e.target as HTMLDetailsElement;
  const k = d.dataset?.keep;
  if (k) (d.open ? openKeys.add(k) : openKeys.delete(k));
}, true);
new MutationObserver(() => {
  for (const k of openKeys) {
    const d = document.querySelector<HTMLDetailsElement>(`details[data-keep="${CSS.escape(k)}"]:not([open])`);
    if (d) d.open = true;
  }
}).observe(document.body, { childList: true, subtree: true });

// ── boot ─────────────────────────────────────────────────────────────
async function boot(): Promise<void> {
  hydrateIcons();
  renderTools(); renderHint(); renderSources(); renderManifest(); renderLayersPanel();
  try {
    [S.config, S.countries, S.specs] = await Promise.all([api.config(), api.countries(), api.sources()]);
  } catch (e) {
    document.body.insertAdjacentHTML("afterbegin", `<div class="note block" role="alert" style="margin:0;border-width:0 0 1px"><span class="ic">${icon("alert")}</span><b>The fetcher server isn't running</b><p>${esc((e as Error).message)} The page retries every 5 seconds.</p></div>`);
    setTimeout(() => location.reload(), 5000);
    return;
  }
  S.included = new Set(S.specs.map((s) => s.source));
  renderHeader();
  loadLoopOptions();
  try {
    const pref = JSON.parse(localStorage.getItem("leg-street") ?? "null");
    if (pref?.clip) { S.streetClip = true; map.setStreetClip(true); }
    if (pref?.on) setStreet(true);
  } catch { /* no stored preference */ }
  refreshSaved();
  let saved: Record<string, unknown> | null = null;
  try { saved = JSON.parse(sessionStorage.getItem(STORE) ?? "null"); } catch { saved = null; }
  if (saved) {
    S.name = String(saved.name ?? ""); $<HTMLInputElement>("area-name").value = S.name;
    S.nameAuto = !S.name; S.countryAuto = !saved.iso3; // restored values count as chosen
    S.overrides = (saved.overrides as typeof S.overrides) ?? {};
    S.pinned = (saved.pinned as typeof S.pinned) ?? {};
    S.refresh = !!saved.refresh;
    if (saved.mode === "free" || saved.mode === "snap") S.mode = saved.mode;
    if (typeof saved.minShare === "number") S.minShare = saved.minShare;
    S.include = new Set((saved.include as string[]) ?? []); S.exclude = new Set((saved.exclude as string[]) ?? []);
    S.levelOverride = (saved.levelOverride as Level | null) ?? null;
    renderMode();
    if (Array.isArray(saved.included)) S.included = new Set(saved.included as string[]);
    if (saved.iso3) pickCountry(String(saved.iso3), false);
    if (saved.geom) { S.geom = saved.geom as Geo; renderLayersPanel(); await map.setArea(S.geom, true); }
    if (saved.jobId) {
      S.job = { job_id: String(saved.jobId), area_id: "", running: true, refresh: S.refresh, pinned: S.pinned, counts: { queued: 0, running: 0, reused: 0, done: 0, failed: 0 }, sources: [] };
      await poll();
      if (S.job && !S.job.running) loadLayers();
    }
  }
  renderAll();
  if (S.geom) validate();
}
boot();
