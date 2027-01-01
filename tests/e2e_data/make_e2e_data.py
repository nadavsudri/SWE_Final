"""Cuts the small real-data areas used by tests/test_e2e.py out of full fetched areas.

  python tests/e2e_data/make_e2e_data.py        (from the project root; needs data/raw and data/processed)

Each area is a few whole districts: the fetched files (WorldPop, geoBoundaries, Malaria Atlas friction,
facilities) are clipped, never changed. The Egypt area's raw files no longer exist, so it is cut from
its preprocessing output instead. `expected.json` keeps what the FULL area's preprocessing found for
the same districts, so the tests compare against a separate run on the original files.
"""
import csv
import gzip
import hashlib
import io
import json
import math
from pathlib import Path

import rasterio
from rasterio.windows import Window, from_bounds
from shapely import union_all
from shapely.geometry import box, mapping, shape

from leg.data import Area
from leg.names import clean
from leg.prep.run import parent_snapshots, pick, pick_boundaries

HERE = Path(__file__).parent
RAW, PROCESSED = Path("data/raw"), Path("data/processed")
AREAS = {  # name: (iso3, fetched area, its preprocessing run, districts, what makes it different)
    "bale": ("ETH", "eth_ethiopia_16ed9cfc", "2026-12-07T203525Z", ["Hawi Gudina", "Seru", "Amigna", "Chole"],
             "rural highlands; one source name ends with a line break"),
    "tigray": ("ETH", "eth_ethiopia_b23d35b4", "2026-12-08T151510Z", ["Alaje", "Endamehoni", "Raya Azebo", "Yalo"],
               "mostly covered highlands next to a thinly covered lowland district"),
    "wollo": ("ETH", "eth_negev_6dfcdf57", "2026-11-27T175107Z", ["Delanta", "Dawunt", "Wadla", "Ambasel"],
              "almost no known facilities: one for four districts"),
    "sanaa": ("YEM", "yem_egypt_ba184309", "2026-11-27T174158Z",
              ["Old City", "Shu'ub", "Arhab", "Nihm", "Bani Hushaysh", "Khawlan"],
              "dense capital with a two-cell district, ADM2 districts, apostrophes in names"),
}
EGYPT = ("egy_egypt_3cae486d", "2026-11-25T192517Z", ["Al-Qusia", "Dayrut", "Manfalut", "Sahil Silim", "Assuit"])


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def save(snap, dst, write):
    """Copy a snapshot with clipped files; the manifest keeps the original's metadata."""
    dst.mkdir(parents=True, exist_ok=True)
    write(snap.path, dst)
    man = dict(snap.manifest)
    man["clipped_from"] = str(snap.path)
    man["files"] = {p.name: {"bytes": p.stat().st_size, "sha256": sha(p)} for p in sorted(dst.iterdir())}
    (dst / "manifest.json").write_text(json.dumps(man, ensure_ascii=False, indent=1))


def clip_tif(name, bounds):
    def write(src, dst):
        with rasterio.open(src / name) as f:
            w = from_bounds(*bounds, f.transform)   # whole pixels, inside the file
            x0, y0 = max(0, math.floor(w.col_off)), max(0, math.floor(w.row_off))
            x1 = min(f.width, math.ceil(w.col_off + w.width))
            y1 = min(f.height, math.ceil(w.row_off + w.height))
            w = Window(x0, y0, x1 - x0, y1 - y0)
            prof = {"driver": "GTiff", "dtype": f.dtypes[0], "count": 1, "crs": f.crs, "nodata": f.nodata,
                    "width": int(w.width), "height": int(w.height), "transform": f.window_transform(w),
                    "compress": "deflate", "predictor": 3}
            with rasterio.open(dst / name, "w", **prof) as o:
                o.write(f.read(window=w))
    return write


def keep_features(names, keep):
    def write(src, dst):
        fc = json.loads((src / names[0]).read_text())
        fc["features"] = [g for g in map(keep, fc["features"]) if g]
        for n in names:
            (dst / n).write_text(json.dumps(fc, ensure_ascii=False))
    return write


def rows_of(path, wanted):
    with open(path, newline="") as f:
        return [r for r in csv.DictReader(f) if clean(r["ADM3"]) in wanted]


def district_facts(run, wanted):
    return {clean(r["ADM3"]): {"population": round(float(r["population"])), "cells": int(r["cells"])}
            for r in rows_of(run / "districts.csv", wanted)}


def main():
    expected = {}
    for name, (iso3, src_id, run_id, wanted, why) in AREAS.items():
        rec = json.loads((RAW / src_id / "area.json").read_text())
        bd = pick_boundaries(RAW, src_id, rec, {})
        feats = [f for f in json.loads((bd.path / "districts.geojson").read_text())["features"]
                 if clean(f["properties"]["name"]) in wanted]
        assert len(feats) == len(wanted), (name, [f["properties"]["name"] for f in feats])
        ids = {f["properties"]["unit_id"] for f in feats}
        geom = union_all([shape(f["geometry"]) for f in feats])
        x0, y0, x1, y1 = geom.bounds
        frame = box(x0 - .01, y0 - .01, x1 + .01, y1 + .01)
        drawn = Area(f"e2e-{name}", iso3, frame)
        area_id = f"{iso3.lower()}_e2e-{name}"
        base = HERE / "raw" / area_id

        def near(f):
            return f if shape(f["geometry"]).intersects(frame) else None

        def cut(f):
            g = shape(f["geometry"]).buffer(0).intersection(frame)
            return None if g.is_empty else {**f, "geometry": mapping(g)}

        for source in ("worldpop", "friction", "osm_facilities", "public_facilities"):
            s = pick(RAW, src_id, source, {})
            if s is None:
                continue
            pad = 0.1 if source == "friction" else 0
            w = (clip_tif("population.tif", frame.bounds) if source == "worldpop" else
                 clip_tif("friction.tif", frame.buffer(pad).bounds) if source == "friction" else
                 keep_features(["facilities.geojson"], near))
            save(s, base / source / s.id, w)
        save(bd, base / "boundaries" / bd.id,
             keep_features(["districts.geojson"], lambda f: f if f["properties"]["unit_id"] in ids else None))
        for s in parent_snapshots(RAW, rec, bd, fetch=False):
            save(s, HERE / "raw" / drawn.area_id / "boundaries" / s.id, keep_features(["districts.geojson"], cut))
        (base / "area.json").write_text(json.dumps({
            "mode": "snap", "drawn_area": drawn.to_geojson(), "drawn_area_id": drawn.area_id,
            "level_choice": {k: rec["level_choice"][k] for k in ("provider", "level")}}, indent=1))
        expected[name] = {"area_id": area_id, "about": why, "cut_from": f"{src_id}/{run_id}",
                          "districts": district_facts(PROCESSED / src_id / run_id, wanted)}

    src_id, run_id, wanted = EGYPT
    run, out = PROCESSED / src_id / run_id, HERE / "prepared" / "egypt"
    out.mkdir(parents=True, exist_ok=True)
    cells = {r["cell"] for r in rows_of(run / "population.csv", wanted)}
    for fn in ("population.csv", "districts.csv", "existing.csv", "pairwise_costs.csv"):
        with open(run / fn, newline="") as f, gzip.GzipFile(out / (fn + ".gz"), "wb", mtime=0) as gz:
            rd = csv.DictReader(f)
            keep = {"pairwise_costs.csv": lambda r: r["cell_i"] in cells and r["cell_j"] in cells,
                    "existing.csv": lambda r: r["cell"] in cells}.get(fn, lambda r: clean(r["ADM3"]) in wanted)
            t = io.TextIOWrapper(gz, newline="", encoding="utf-8")
            wr = csv.DictWriter(t, rd.fieldnames)
            wr.writeheader()
            wr.writerows(r for r in rd if keep(r))
            t.flush()
    expected["egypt"] = {"area_id": "egy_e2e-egypt", "about": "Nile valley, three districts with no coverage at all",
                         "cut_from": f"{src_id}/{run_id}", "districts": district_facts(run, wanted)}
    (HERE / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=1))

    items = json.loads(Path("data/advice/example_c89c0ed2/scoring.json").read_text())["items"]
    (HERE / "claude_scoring_reply.json").write_text(json.dumps(
        {"items": [{k: i[k] for k in ("advice", "measurable", "interpretation", "code")} for i in items]},
        ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
