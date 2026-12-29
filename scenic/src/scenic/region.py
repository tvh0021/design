"""The 12-area map: New York and the states around it, from Washington, DC to
Maine (docs/REGION.md).

    scenic region build --base NY_DATA --out DATA    # NY_DATA: a finished New York data folder
    SCENIC_DATA=DATA scenic serve --runtime

The result is an ordinary data folder (graph/, score/, places/) plus
region.json, so everything that reads New York's data reads it unchanged.

1. fetch   the other states' OSM extracts, elevation tiles and state lines.
2. graph   one road network from all extracts together. Roads join where they
           cross a state line, so drives and loops do too.
3. score   each state on its own, in states/<CODE>/, over its roads plus a
           strip (BUFFER_M) of its neighbours', so that water, hills, junctions
           and smoothing near the line see both sides.
4. merge   New York's roads keep the scores, travel times and moments they have
           in NY_DATA. Every other road takes the raw score of its own state's
           run, read off New York's scale: S = 0.8 means "as scenic as the New
           York road that beats 80 % of New York's road miles", in every state.
"""

from __future__ import annotations

import json
import os
import pickle
import shutil
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from multiprocessing import get_context
from pathlib import Path

import numpy as np

CRS = "EPSG:5070"
BUFFER_M = 5000.0        # strip of neighbouring roads scored with each state
SOURCE_REACH_M = 15000.0  # extracts of states this close are read for its water, places, ...
SCALE_KNOTS = 2000       # points kept of New York's score scale
GEOFABRIK = "https://download.geofabrik.de/north-america/us/{slug}-latest.osm.pbf"
SKIP_STAGES = ("outputs", "validate", "validate_routes")  # New York's own checks and plots


@dataclass(frozen=True)
class Area:
    code: str
    fips: str
    name: str
    slug: str  # Geofabrik file name


AREAS = (  # New York first: its data is the base and wins where extracts overlap
    Area("NY", "36", "New York", "new-york"),
    Area("PA", "42", "Pennsylvania", "pennsylvania"),
    Area("NJ", "34", "New Jersey", "new-jersey"),
    Area("CT", "09", "Connecticut", "connecticut"),
    Area("MA", "25", "Massachusetts", "massachusetts"),
    Area("VT", "50", "Vermont", "vermont"),
    Area("NH", "33", "New Hampshire", "new-hampshire"),
    Area("ME", "23", "Maine", "maine"),
    Area("RI", "44", "Rhode Island", "rhode-island"),
    Area("DE", "10", "Delaware", "delaware"),
    Area("MD", "24", "Maryland", "maryland"),
    Area("DC", "11", "District of Columbia", "district-of-columbia"),
)
REGION_NAME = "the Northeast"


def log(msg: str) -> None:
    print(msg, flush=True)


# --------------------------------------------------------------------------
# State lines


def state_shapes(boundary_dir: Path) -> tuple[list, list]:
    """(WGS84, EPSG:5070) polygons of AREAS, in that order."""
    from pyproj import Transformer
    from shapely.ops import transform

    from .boundary import census_states, fetch_archive

    by_fips = {p["STATEFP"]: g for p, g in census_states(fetch_archive(boundary_dir))}
    tr = Transformer.from_crs("EPSG:4326", CRS, always_xy=True)
    ll = [by_fips[a.fips] for a in AREAS]
    return ll, [transform(tr.transform, g) for g in ll]


def inside(polygon, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Points in the polygon; those outside its box are not tested."""
    import shapely

    x0, y0, x1, y1 = polygon.bounds
    out = np.zeros(len(x), bool)
    i = np.flatnonzero((x >= x0) & (x <= x1) & (y >= y0) & (y <= y1))
    if len(i):
        shapely.prepare(polygon)
        out[i] = shapely.contains_xy(polygon, x[i], y[i])
    return out


def owners(polygons: list, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Index of the state each point lies in, or of the nearest one (roads
    just over the Canadian, Ohio or Virginia line that an extract carries)."""
    import shapely

    out = np.full(len(x), -1, np.int8)
    for k, p in enumerate(polygons):
        todo = np.flatnonzero(out < 0)
        out[todo[inside(p, x[todo], y[todo])]] = k
    rest = np.flatnonzero(out < 0)
    if len(rest):
        pts = shapely.points(x[rest], y[rest])
        simple = [p.simplify(50.0) for p in polygons]
        out[rest] = np.argmin([shapely.distance(p, pts) for p in simple], axis=0)
    return out


# --------------------------------------------------------------------------
# 1. Downloads


def dem_tiles(shapes_ll: list) -> list[str]:
    """3DEP 1 x 1 degree tiles (named by their NW corner) within ~0.15 degrees of any area."""
    import shapely
    from shapely.ops import unary_union

    land = unary_union([g.simplify(0.01).buffer(0.15) for g in shapes_ll])
    w, s, e, n = land.bounds
    return [f"n{la:02d}w{-lo:03d}" for la in range(int(np.floor(s)) + 1, int(np.ceil(n)) + 1)
            for lo in range(int(np.floor(w)), int(np.ceil(e)))
            if land.intersects(shapely.box(lo, la - 1, lo + 1, la))]


def _reuse(src: Path, dst: Path) -> None:
    """Hard link `src` as `dst` (copy across disks) unless `dst` is there."""
    if dst.exists() or not src.exists():
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def fetch(base: Path, out: Path, shapes_ll: list) -> None:
    from .boundary import NORTHEAST, fetch_boundary
    from .fetch import fetch_osm
    from .layers import fetch_dem, nlcd_tif_name

    raw = out / "raw"
    for tile in (base / "raw" / "dem").glob("USGS_1_*.tif"):
        _reuse(tile, raw / "dem" / tile.name)
    _reuse(base / "raw" / "nlcd" / nlcd_tif_name(), raw / "nlcd" / nlcd_tif_name())
    ny = extract(out, AREAS[0])
    _reuse(base / "raw" / ny.name, ny)
    for a in AREAS[1:]:
        # A finished extract is kept even when Geofabrik has a newer one: all
        # states must come from the same day, or roads near a line would not join.
        if not extract(out, a).with_name(extract(out, a).name + ".md5").exists():
            fetch_osm(GEOFABRIK.format(slug=a.slug), raw_dir=raw)
    got = fetch_dem(raw, tiles=dem_tiles(shapes_ll))
    log(f"elevation: {sum(t['status'] != 'missing' for t in got)} tiles, "
        f"{sum(t['status'] == 'missing' for t in got)} all water or not published")
    fetch_boundary(mask_path(out), NORTHEAST, REGION_NAME)


def extract(out: Path, area: Area) -> Path:
    return out / "raw" / f"{area.slug}-latest.osm.pbf"


def mask_path(out: Path) -> Path:
    return out / "boundary" / "northeast.geojson"


# --------------------------------------------------------------------------
# 2. One road network


def _read_extract(pbf: str) -> bytes:
    from .graph import read_controls, read_ways

    ways, _ = read_ways(Path(pbf), progress=False)
    return pickle.dumps((ways, read_controls(Path(pbf))), protocol=5)


def select_ways(ways: list, ny_ll, others_ll) -> list[np.ndarray]:
    """Which ways of each extract to keep (ways[0] is New York's), so every
    road is there once. An extract holds whole ways that cross its edge, so
    neighbours share them.

    New York's extract is older than the others. A way wholly in New York comes
    from New York's extract only and a way wholly in another state from that
    state's only; one that crosses the line comes from New York's if it is there.
    Otherwise the first extract that has a way supplies it. A way whose every
    segment New York already has (it was split since) is dropped."""

    def per_way(w, flag, reduce):
        return reduce.reduceat(flag, w.offsets[:-1]) if len(w.way_id) else np.zeros(0, bool)

    def segments(w, sel):
        """(way, key) of the selected ways' node pairs, either direction."""
        of = np.repeat(np.arange(len(w.way_id)), np.diff(w.offsets))
        i = np.flatnonzero((of[1:] == of[:-1]) & sel[of[:-1]])
        a, b = w.node_id[i].astype(np.uint64), w.node_id[i + 1].astype(np.uint64)
        return of[i], np.minimum(a, b) * np.uint64(0x9E3779B97F4A7C15) + np.maximum(a, b)

    ny = ways[0]
    in_ny = inside(ny_ll, ny.lon, ny.lat)
    in_other = inside(others_ll, ny.lon, ny.lat)
    keep = [per_way(ny, in_ny, np.logical_or) | ~per_way(ny, in_other, np.logical_or)]
    seen = ny.way_id[keep[0]]
    _, ny_seg = segments(ny, keep[0])
    ny_seg = np.unique(ny_seg)
    for w in ways[1:]:
        p_in = inside(ny_ll, w.lon, w.lat)
        k = ~np.isin(w.way_id, seen) & ~per_way(w, p_in, np.logical_and)
        touches = k & per_way(w, p_in, np.logical_or)
        if touches.any():
            of, seg = segments(w, touches)
            new = np.bincount(of, weights=~np.isin(seg, ny_seg), minlength=len(k)) > 0
            k &= new | ~touches
        keep.append(k)
        seen = np.concatenate([seen, w.way_id[k]])
    return keep


def join_ways(ways: list, keep: list[np.ndarray]):
    """One Ways holding the kept ways of every extract, in order."""
    from .graph import Ways

    def points(w, k):
        return np.repeat(k, np.diff(w.offsets))

    cols = {}
    for c in ("way_id", "direction", "speed_mph", "maxspeed_tagged"):
        cols[c] = np.concatenate([getattr(w, c)[k] for w, k in zip(ways, keep)])
    for c in ("highway", "name", "ref", "surface"):
        cols[c] = [getattr(w, c)[i] for w, k in zip(ways, keep) for i in np.flatnonzero(k)]
    for c in ("node_id", "lon", "lat"):
        cols[c] = np.concatenate([getattr(w, c)[points(w, k)] for w, k in zip(ways, keep)])
    sizes = np.concatenate([np.diff(w.offsets)[k] for w, k in zip(ways, keep)])
    return Ways(**cols, offsets=np.concatenate([[0], np.cumsum(sizes)]))


def join_controls(parts: list):
    """Traffic controls of every extract, one per node, sorted by node id."""
    from .graph import Controls

    ids = np.concatenate([c.node_id for c in parts])
    _, first = np.unique(ids, return_index=True)  # the first extract wins
    return Controls(*(np.concatenate([getattr(c, f) for c in parts])[first]
                      for f in ("node_id", "kind", "weight", "all_way")))


def by_first_use(g):
    """Renumber the nodes in the order the edges use them. Edges are grouped by
    state, so each state's nodes end up together, as they are in memory-mapped
    files read by one search."""
    ends = np.column_stack([g.u, g.v]).ravel()
    node, first = np.unique(ends, return_index=True)
    order = node[np.argsort(first)]
    rank = np.empty(len(g.node_osm_id), np.int32)
    rank[order] = np.arange(len(order), dtype=np.int32)
    g.u, g.v = rank[g.u], rank[g.v]
    g.node_osm_id, g.node_lon, g.node_lat = g.node_osm_id[order], g.node_lon[order], g.node_lat[order]
    return g


def match_rows(a: list[np.ndarray], b: list[np.ndarray]) -> np.ndarray:
    """For each row of integer columns `a`, the row of `b` with the same values
    (the n-th copy matches the n-th copy), or -1."""
    na, nb = len(a[0]), len(b[0])
    cols = [np.concatenate([p, q]) for p, q in zip(a, b)]
    src = np.concatenate([np.zeros(na, np.int8), np.ones(nb, np.int8)])
    row = np.concatenate([np.arange(na), np.arange(nb)])

    def groups(keys):  # sorted order and group start flags; stable, so rows stay in order
        order = np.lexsort(keys[::-1])
        new = np.ones(len(order), bool)
        new[1:] = np.any([k[order][1:] != k[order][:-1] for k in keys], axis=0)
        return order, new

    order, new = groups([*cols, src])
    start = np.flatnonzero(new)
    copy = np.empty(len(row), np.int64)
    copy[order] = np.arange(len(order)) - np.repeat(start, np.diff(np.append(start, len(order))))
    # Now a group (same values, same copy) has at most one row of each side, a's first.
    order, new = groups([*cols, copy])
    i = np.flatnonzero(~new)
    out = np.full(na, -1, np.int64)
    out[row[order[i - 1]]] = row[order[i]]
    return out


def edge_midpoints(ways, g) -> tuple[np.ndarray, np.ndarray]:
    """EPSG:5070 position halfway between each edge's middle vertices."""
    from .score import project_lonlat

    n = np.diff(g.geom_off)
    a, b = g.geom_idx[g.geom_off[:-1] + (n - 1) // 2], g.geom_idx[g.geom_off[:-1] + n // 2]
    return project_lonlat((ways.lon[a] + ways.lon[b]) / 2, (ways.lat[a] + ways.lat[b]) / 2)


def build_graph(base: Path, out: Path, shapes_ll: list, shapes_xy: list, jobs: int) -> None:
    """graph/ (edges, nodes, delays) and states/{owner,base_row}.npy: per edge,
    the index in AREAS of the state it is in, and its row in the base's
    edges.parquet if that has the very same edge (else -1)."""
    import pyarrow.parquet as pq
    from shapely.ops import unary_union

    from .graph import (DELAY_COLUMNS, edge_delay_features, free_flow_time, read_edge_delays,
                        read_edges_fingerprint, save_graph, simplify, write_edge_delays)
    from .score import project_lonlat

    t0 = time.monotonic()
    with ProcessPoolExecutor(jobs, mp_context=get_context("spawn")) as ex:
        parts = [pickle.loads(b) for b in ex.map(_read_extract, [str(extract(out, a)) for a in AREAS])]
    log(f"read {sum(len(w.way_id) for w, _ in parts):,} roads from {len(parts)} extracts "
        f"({time.monotonic() - t0:.0f} s)")
    all_ways = [w for w, _ in parts]
    keep = select_ways(all_ways, shapes_ll[0], unary_union(shapes_ll[1:]))
    log("kept " + ", ".join(f"{a.code} {int(k.sum()):,}/{len(k):,}" for a, k in zip(AREAS, keep)))
    ways = join_ways(all_ways, keep)
    controls = join_controls([c for _, c in parts])
    del parts, all_ways
    g = by_first_use(simplify(ways))
    stats = save_graph(ways, g, out / "graph")

    bz = np.load(base / "graph" / "nodes.npz")
    bt = pq.read_table(base / "graph" / "edges.parquet", columns=["u", "v", "way_id", "length_m"])
    base_row = match_rows([ways.way_id[g.edge_way], g.node_osm_id[g.u], g.node_osm_id[g.v]],
                          [bt["way_id"].to_numpy(), *(bz["osm_id"][bt[c].to_numpy()] for c in ("u", "v"))])
    # Lengths are differences of a running sum, so equal ones can differ in the last digits.
    base_row[np.abs(g.length_m - bt["length_m"].to_numpy()[base_row]) > 0.01] = -1
    owner = owners(shapes_xy, *edge_midpoints(ways, g))
    (out / "states").mkdir(exist_ok=True)
    np.save(out / "states" / "owner.npy", owner)
    np.save(out / "states" / "base_row.npy", base_row)

    # Delays: New York's roads keep the counts they have, and every road takes the
    # parameters New York's times were made with (the code has them rounded).
    feats = edge_delay_features(ways, g, controls, project=project_lonlat)
    bd_path = base / "graph" / "edge_delays.parquet"
    bd = read_edge_delays(bd_path, read_edges_fingerprint(base / "graph"))
    params = json.loads(pq.read_schema(bd_path).metadata[b"delay_params"])
    ny = np.flatnonzero((owner == 0) & (base_row >= 0))
    for c in DELAY_COLUMNS:
        feats[c][ny] = bd[c].to_numpy()[base_row[ny]]
    write_edge_delays(feats, free_flow_time(ways, g), out / "graph", params)
    per_state = {a.code: int(n) for a, n in zip(AREAS, np.bincount(owner, minlength=len(AREAS)))}
    report = {**stats, "edges_by_state": per_state, "new_york_edges_unchanged": int(len(ny)),
              "new_york_edges_new": int(per_state["NY"] - len(ny)), "seconds": round(time.monotonic() - t0, 1)}
    (out / "graph" / "build_report.json").write_text(json.dumps(report, indent=2) + "\n")
    log(json.dumps(report, indent=2))


# --------------------------------------------------------------------------
# 3. Each state on its own


def split(out: Path, shapes_xy: list, codes: list[str]) -> None:
    """states/<CODE>/graph: the state's edges plus those within BUFFER_M of it,
    with rows.npy giving their rows in the joint edges.parquet. Node numbers
    stay the joint ones."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    import shapely

    from .score import project_lonlat

    t = pq.read_table(out / "graph" / "edges.parquet").combine_chunks()
    owner = np.load(out / "states" / "owner.npy")
    lon, lat = t.column("lon").chunk(0), t.column("lat").chunk(0)
    off = lon.offsets.to_numpy()
    mid = (off[:-1] + off[1:] - 1) // 2
    x, y = project_lonlat(lon.values.to_numpy()[mid], lat.values.to_numpy()[mid])
    for k, a in enumerate(AREAS):
        if a.code not in codes:
            continue
        near = inside(shapes_xy[k].simplify(100.0).buffer(BUFFER_M), x, y)
        rows = np.flatnonzero((owner == k) | near)
        d = out / "states" / a.code / "graph"
        d.mkdir(parents=True, exist_ok=True)
        pq.write_table(t.take(pa.array(rows)), d / "edges.parquet", compression="zstd")
        np.save(d / "rows.npy", rows)
        log(f"{a.code}: {int((owner == k).sum()):,} roads of its own, {len(rows):,} with its border strip")


def sources(out: Path, shapes_xy: list, k: int) -> list[Path]:
    """Extracts to read for state `k`: its own and those of states close by."""
    me = shapes_xy[k].simplify(200.0)
    near = [j for j in range(len(AREAS)) if j != k and me.dwithin(shapes_xy[j].simplify(200.0), SOURCE_REACH_M)]
    return [extract(out, AREAS[j]) for j in (k, *near)]


def _score_state(out: str, code: str, extracts: list[str]) -> tuple[str, float]:
    import contextlib

    from .score_stages import run

    out = Path(out)
    d = out / "states" / code
    t0 = time.monotonic()
    with open(d / "build.log", "w") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        run(graph_dir=d / "graph", out_dir=d / "score", raw_dir=out / "raw", rasters_dir=d / "rasters",
            extracts=extracts, boundary=mask_path(out), skip=SKIP_STAGES)
    return code, time.monotonic() - t0


def score_states(out: Path, shapes_xy: list, codes: list[str], jobs: int) -> None:
    todo = [(k, a.code) for k, a in enumerate(AREAS) if a.code in codes]
    owner = np.load(out / "states" / "owner.npy")
    todo.sort(key=lambda t: -int((owner == t[0]).sum()))  # longest first
    with ProcessPoolExecutor(jobs, mp_context=get_context("spawn")) as ex:
        runs = [ex.submit(_score_state, str(out), c, [str(p) for p in sources(out, shapes_xy, k)]) for k, c in todo]
        for r in runs:
            code, secs = r.result()
            log(f"{code}: scored in {secs / 60:.1f} min")


# --------------------------------------------------------------------------
# 4. Merge


def ny_scale(base: Path) -> dict[str, np.ndarray]:
    """New York's score scale, raw (smoothed) score -> S, from its own
    scores.parquet: S at SCALE_KNOTS + 1 raw scores spaced evenly in S."""
    from .score import load

    t = load(base / "graph" / "edges.parquet", base / "score" / "scores.parquet",
             columns=["smooth", "S", "excluded"])
    on = ~t["excluded"].to_numpy()
    raw, S = t["smooth"].to_numpy()[on].astype(np.float64), t["S"].to_numpy()[on].astype(np.float64)
    raw, i = np.unique(raw, return_index=True)
    S = S[i]
    pick = np.unique(np.clip(np.searchsorted(S, np.linspace(0, 1, SCALE_KNOTS + 1)), 0, len(S) - 1))
    return {"raw": raw[pick], "S": S[pick]}


def on_scale(scale: dict[str, np.ndarray], raw: np.ndarray) -> np.ndarray:
    """S on New York's scale. A road duller or more scenic than any in New York
    gets New York's lowest or highest S."""
    return np.interp(raw, scale["raw"], scale["S"])


def merge_scores(base: Path, out: Path, scale: dict[str, np.ndarray]) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from .score import write_scores

    et = pq.read_table(out / "graph" / "edges.parquet", columns=["u", "v", "way_id"])
    owner, base_row = (np.load(out / "states" / f"{n}.npy") for n in ("owner", "base_row"))
    n = len(owner)
    bt = pq.read_table(base / "score" / "scores.parquet").combine_chunks()
    cols = {c: np.zeros(n, bt[c].to_numpy().dtype) for c in bt.column_names}
    done = np.zeros(n, bool)

    def put(rows, table, src):
        for c in cols:
            cols[c][rows] = table[c].to_numpy()[src]
        done[rows] = True

    ny = np.flatnonzero((owner == 0) & (base_row >= 0))
    put(ny, bt, base_row[ny])
    # The few New York roads that differ (cut at the edge of the old extract or
    # joined by a new junction on the line) are in a neighbour's border strip.
    new = np.zeros(n, bool)
    for pass_ in ("own", "strip"):
        for k, a in enumerate(AREAS[1:], 1):
            rows = np.load(out / "states" / a.code / "graph" / "rows.npy")
            i = np.flatnonzero(~done[rows] & (owner[rows] == (k if pass_ == "own" else 0)))
            if len(i) == 0:
                continue
            put(rows[i], pq.read_table(out / "states" / a.code / "score" / "scores.parquet").combine_chunks(), i)
            new[rows[i]] = True
    if not done.all():
        raise RuntimeError(f"{int((~done).sum())} roads have no score")
    active = new & ~cols["excluded"]
    cols["S"][active] = on_scale(scale, cols["smooth"][active])
    cols["edge_idx"] = np.arange(n, dtype=np.int32)
    for c in ("u", "v", "way_id"):
        cols[c] = et[c].to_numpy()
    table = pa.table({c: pa.array(a, bt.schema.field(c).type) for c, a in cols.items()})
    write_scores(table, out / "graph" / "edges.parquet", out / "score" / "scores.parquet")
    log(f"scores: {len(ny):,} New York roads as they were, {int(new.sum()):,} on New York's scale")


def drop_repeats(state: np.ndarray, m: np.ndarray, kind: np.ndarray, x: np.ndarray, y: np.ndarray, mc: dict) -> np.ndarray:
    """Mask of moments to keep where two states found the same place from
    either side of the line. Within a state the detector already keeps them
    apart, so only moments of different states are compared, by its own rules:
    town centers `town_spacing_m`, vistas `vista_spacing_m`, any two others
    `cluster_cross_m`. New York's stay; otherwise the better one does."""
    from scipy.spatial import cKDTree

    keep = np.ones(len(m), bool)
    if len(m) == 0:
        return keep
    town, vista = kind == "town", kind == "vista"
    reach = max(mc["town_spacing_m"], mc["vista_spacing_m"], mc["cluster_cross_m"])
    pairs = cKDTree(np.column_stack([x, y])).query_pairs(reach, output_type="ndarray")
    a, b = pairs[:, 0], pairs[:, 1]
    limit = np.where(town[a] & town[b], mc["town_spacing_m"],
                     np.where(vista[a] & vista[b], mc["vista_spacing_m"], mc["cluster_cross_m"]))
    clash = (state[a] != state[b]) & (town[a] == town[b]) & (np.hypot(x[a] - x[b], y[a] - y[b]) <= limit)
    a, b = a[clash], b[clash]
    rank = np.empty(len(m), np.int64)
    rank[np.lexsort((np.arange(len(m)), -m, state != 0))] = np.arange(len(m))
    a, b = np.where(rank[a] < rank[b], a, b), np.where(rank[a] < rank[b], b, a)
    for i, j in sorted(zip(a.tolist(), b.tolist()), key=lambda p: (rank[p[0]], rank[p[1]])):
        if keep[i]:
            keep[j] = False
    return keep


def merge_moments(base: Path, out: Path, mc: dict) -> None:
    """Each moment comes from the state its own road is in."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    from .graph import FINGERPRINT_KEY, read_edges_fingerprint
    from .score import _dict_col, road_keys

    owner, base_row = (np.load(out / "states" / f"{n}.npy") for n in ("owner", "base_row"))
    n = len(owner)
    parts, states = [], []
    for k, a in enumerate(AREAS):
        if k == 0:
            t = pq.read_table(base / "score" / "moments.parquet")
            to_joint = np.full(pq.read_metadata(base / "graph" / "edges.parquet").num_rows, -1, np.int64)
            i = np.flatnonzero(base_row >= 0)
            to_joint[base_row[i]] = i
        else:
            t = pq.read_table(out / "states" / a.code / "score" / "moments.parquet")
            to_joint = np.load(out / "states" / a.code / "graph" / "rows.npy")
        t = t.replace_schema_metadata(None)
        e = to_joint[t["edge_idx"].to_numpy()]
        mine = np.flatnonzero((e >= 0) & (owner[e] == k))
        t, e = t.take(pa.array(mine)).combine_chunks(), e[mine]
        members = [[int(j) for j in to_joint[np.asarray(m, np.int64)] if j >= 0] for m in t["members"].to_pylist()]
        for c, v in (("edge_idx", e), ("members", members), ("n_edges", [len(m) for m in members])):
            f = t.schema.field(c)
            t = t.set_column(t.schema.get_field_index(c), f, pa.array(v, f.type))
        parts.append(t)
        states.append(np.full(t.num_rows, k))
    t, state = pa.concat_tables(parts).combine_chunks(), np.concatenate(states)
    keep = drop_repeats(state, t["m"].to_numpy(), np.asarray(t["type"].to_pylist(), dtype=object),
                        t["x"].to_numpy(), t["y"].to_numpy(), mc)
    t = t.filter(pa.array(keep)).combine_chunks()
    # Road keys are numbered per run: number them again over the whole network,
    # so a road keeps one key across a state line.
    et = pq.read_table(out / "graph" / "edges.parquet", columns=["ref", "name", "way_id"])
    key = road_keys(_dict_col(et, "ref"), _dict_col(et, "name"), et["way_id"].to_numpy())
    e = t["edge_idx"].to_numpy()
    for c, v in (("id", np.arange(t.num_rows)), ("key", key[e])):
        f = t.schema.field(c)
        t = t.set_column(t.schema.get_field_index(c), f, pa.array(v, f.type))
    assert len(key) == n
    fp = read_edges_fingerprint(out / "graph")
    pq.write_table(t.replace_schema_metadata({FINGERPRINT_KEY: fp.encode()}), out / "score" / "moments.parquet",
                   compression="zstd")
    count = np.bincount(state[keep], minlength=len(AREAS))
    log(f"moments: {t.num_rows:,} (" + ", ".join(f"{a.code} {c:,}" for a, c in zip(AREAS, count))
        + f"); {int((~keep).sum())} found from both sides of a line")


def write_region(base: Path, out: Path, scale: dict[str, np.ndarray]) -> None:
    """region.json: the map's name and box, and New York's scale for the page
    ("scenier than p % of New York road miles", the colour classes)."""
    import pyarrow.parquet as pq
    from types import SimpleNamespace

    from .web.server import s_breaks, s_grid

    z = np.load(out / "graph" / "nodes.npz")
    lon, lat = z["lon"][z["lcc"]], z["lat"][z["lcc"]]
    L = pq.read_table(base / "graph" / "edges.parquet", columns=["length_m"])["length_m"].to_numpy()
    S = pq.read_table(base / "score" / "scores.parquet", columns=["S"])["S"].to_numpy()
    g = SimpleNamespace(length_m=L)
    r = {"name": REGION_NAME, "states": {a.code: a.name for a in AREAS},
         "bbox": [float(f(v * 1e4) / 1e4) for f, v in ((np.floor, lat.min()), (np.floor, lon.min()),
                                                       (np.ceil, lat.max()), (np.ceil, lon.max()))],
         "s_breaks": s_breaks(g, S), "s_grid": [round(float(v), 5) for v in s_grid(g, S)],
         "ny_scale": {k: [round(float(x), 6) for x in v] for k, v in scale.items()}}
    (out / "region.json").write_text(json.dumps(r) + "\n")


def merge(base: Path, out: Path) -> None:
    from .places import build_from_extracts
    from .score import load_config

    (out / "score").mkdir(exist_ok=True)
    scale = ny_scale(base)
    merge_scores(base, out, scale)
    merge_moments(base, out, load_config()["moments"])
    write_region(base, out, scale)
    ll, _ = state_shapes(out / "boundary")
    r = build_from_extracts([(a.code, extract(out, a), g) for a, g in zip(AREAS, ll)],
                            out / "places" / "places.json", {a.code: a.name for a in AREAS})
    log(f"places: {r['places']:,}")


# --------------------------------------------------------------------------


STEPS = ("fetch", "graph", "split", "score", "merge")


def build(base: Path, out: Path, steps=STEPS, only: list[str] | None = None, jobs: int = 3) -> int:
    """Run the named steps in order. `only` limits split and score to some states."""
    base, out = Path(base).resolve(), Path(out).resolve()
    missing = [p for p in ("graph/edges.parquet", "graph/nodes.npz", "graph/edge_delays.parquet",
                           "score/scores.parquet", "score/moments.parquet", "raw/new-york-latest.osm.pbf")
               if not (base / p).exists()]
    if missing:
        print(f"scenic region: {base} is not a finished New York build (no {', '.join(missing)}); "
              "run `scenic setup` first", file=sys.stderr)
        return 1
    if base == out:
        print("scenic region: --out must be another folder than --base", file=sys.stderr)
        return 1
    _reuse(base / "boundary" / "tl_2023_us_state.zip", out / "boundary" / "tl_2023_us_state.zip")
    shapes_ll, shapes_xy = state_shapes(out / "boundary")
    codes = [c for c in (only or [a.code for a in AREAS]) if c != "NY"]
    run = {"fetch": lambda: fetch(base, out, shapes_ll),
           "graph": lambda: build_graph(base, out, shapes_ll, shapes_xy, jobs),
           "split": lambda: split(out, shapes_xy, codes),
           "score": lambda: score_states(out, shapes_xy, codes, jobs),
           "merge": lambda: merge(base, out)}
    for s in STEPS:
        if s in steps:
            t0 = time.monotonic()
            log(f"== {s}")
            run[s]()
            log(f"== {s} done in {(time.monotonic() - t0) / 60:.1f} min")
    return 0
