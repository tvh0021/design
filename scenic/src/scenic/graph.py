"""Build the statewide drivable road graph from an OSM PBF extract.

Pipeline:
  1. Read highway ways with pyosmium (node locations cached in C++).
  2. Keep drivable ways (see `is_drivable`), resolve oneway and speed.
  3. Simplify to junction nodes: a node used twice or more (by any kept way,
     or twice by the same way) or a way endpoint. Each edge keeps its full
     geometry and the attributes of its OSM way.
  4. Save edges as parquet (coordinates as list<double> columns) and nodes as npz.
  5. Count traffic signals, stop signs, crossings and junctions per edge and
     save them, with the delayed travel time, in edge_delays.parquet (same
     row order as edges.parquet; see "Delays" below).

Edges whose way is `oneway=-1` are stored reversed, so `oneway=True` always
means "only u -> v".
"""

from __future__ import annotations

import hashlib
import json
import re
import resource
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import data_dir

MPH_TO_MS = 0.44704
EARTH_RADIUS_M = 6_371_008.8

MAIN_CLASSES = (
    "motorway", "trunk", "primary", "secondary", "tertiary",
    "unclassified", "residential", "living_street",
)
LINK_CLASSES = ("motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link")
DRIVABLE = frozenset(MAIN_CLASSES + LINK_CLASSES)

# Default speeds in mph when maxspeed is missing or unparseable.
DEFAULT_SPEED_MPH = {
    "motorway": 65.0,
    "trunk": 55.0,
    "primary": 50.0,
    "secondary": 45.0,
    "tertiary": 40.0,
    "unclassified": 35.0,
    "residential": 25.0,
    "living_street": 15.0,
    **{c: 35.0 for c in LINK_CLASSES},
}

# Access values that make a way unusable for a private car.
NO_ACCESS = frozenset({"no", "private", "agricultural", "forestry"})
# Most specific first: the first one present decides.
ACCESS_KEYS = ("motorcar", "motor_vehicle", "vehicle", "access")

TAG_KEYS = (
    "highway", "oneway", "junction", "maxspeed", "name", "ref", "surface", "area",
    *ACCESS_KEYS,
)

_SPEED_RE = re.compile(r"^(\d+(?:\.\d+)?)\s*(mph|km/h|kmh|kph|knots)?$")

# Bare maxspeed values that, on a US road, are read as mph instead of km/h.
# These are posted US limits that no metric sign uses; US mappers often drop
# the " mph". Ambiguous values (40, 50, 60, ...) keep the km/h convention.
US_MPH_BARE = frozenset({25, 30, 35, 45, 55, 65})

# Rough outline of Canada from Lake Erie to the Bay of Fundy, (lon, lat). It
# follows the midlines of Lake Erie, the Niagara River, Lake Ontario and the
# St. Lawrence, the 45th parallel past Vermont, then the New Hampshire and
# Maine border (Census 2023 state lines). Accurate to a few hundred metres to
# a kilometre; only used to tell US from Canadian bare maxspeed values.
CANADA_OUTLINE = (
    (-82.0, 42.20), (-80.1, 42.40), (-79.4, 42.67), (-79.0, 42.82), (-78.915, 42.885),
    (-78.908, 42.905), (-78.93, 42.95), (-79.01, 43.00), (-79.03, 43.04), (-79.07, 43.075),
    (-79.067, 43.09), (-79.06, 43.105), (-79.068, 43.118), (-79.05, 43.13), (-79.044, 43.153),
    (-79.045, 43.17), (-79.055, 43.25), (-79.065, 43.27), (-79.0, 43.50), (-78.0, 43.62),
    (-77.0, 43.62), (-76.55, 43.90), (-76.44, 44.07), (-76.35, 44.11), (-76.2, 44.18),
    (-76.05, 44.25), (-75.98, 44.33), (-75.85, 44.37), (-75.68, 44.58), (-75.5, 44.703),
    (-75.3, 44.83), (-75.2, 44.88), (-74.95, 44.975), (-74.74, 45.005), (-71.501, 45.0093),
    (-71.491, 45.043), (-71.507, 45.048), (-71.498, 45.07), (-71.428, 45.124), (-71.438, 45.142),
    (-71.397, 45.204), (-71.443, 45.238), (-71.384, 45.234), (-71.357, 45.254), (-71.36, 45.27), (-71.296, 45.299),
    (-71.265, 45.294), (-71.259, 45.272), (-71.231, 45.249), (-71.196, 45.254), (-71.18, 45.24), (-71.162, 45.25),
    (-71.148, 45.239), (-71.124, 45.255), (-71.098, 45.302), (-71.009, 45.319), (-71.01, 45.348),
    (-70.985, 45.332), (-70.952, 45.339), (-70.918, 45.312), (-70.921, 45.279), (-70.895, 45.24),
    (-70.838, 45.235), (-70.849, 45.263), (-70.832, 45.279), (-70.835, 45.294), (-70.812, 45.304),
    (-70.806, 45.322), (-70.82, 45.34), (-70.803, 45.366), (-70.826, 45.4), (-70.798, 45.427), (-70.755, 45.428),
    (-70.724, 45.396), (-70.678, 45.394), (-70.659, 45.378), (-70.635, 45.383), (-70.621, 45.403),
    (-70.651, 45.445), (-70.681, 45.452), (-70.692, 45.474), (-70.716, 45.486), (-70.712, 45.502),
    (-70.723, 45.514), (-70.677, 45.552), (-70.688, 45.569), (-70.645, 45.607), (-70.591, 45.63),
    (-70.559, 45.666), (-70.526, 45.666), (-70.465, 45.707), (-70.4, 45.72), (-70.384, 45.735), (-70.417, 45.796),
    (-70.396, 45.799), (-70.371, 45.835), (-70.259, 45.891), (-70.263, 45.924), (-70.239, 45.944),
    (-70.277, 45.967), (-70.316, 45.963), (-70.284, 45.995), (-70.318, 46.019), (-70.278, 46.056),
    (-70.311, 46.064), (-70.302, 46.082), (-70.286, 46.1), (-70.253, 46.1), (-70.236, 46.145), (-70.293, 46.191),
    (-70.271, 46.211), (-70.232, 46.291), (-70.206, 46.3), (-70.209, 46.329), (-70.191, 46.35), (-70.127, 46.371),
    (-70.097, 46.409), (-70.056, 46.416), (-69.997, 46.696), (-69.224, 47.46), (-69.122, 47.443), (-69.09, 47.424),
    (-69.064, 47.434), (-69.043, 47.427), (-69.031, 47.407), (-69.055, 47.378), (-69.051, 47.256), (-68.9, 47.178),
    (-68.717, 47.241), (-68.618, 47.243), (-68.594, 47.259), (-68.598, 47.27), (-68.58, 47.287), (-68.475, 47.297),
    (-68.449, 47.282), (-68.378, 47.287), (-68.385, 47.324), (-68.363, 47.355), (-68.234, 47.355),
    (-68.155, 47.325), (-68.136, 47.296), (-67.957, 47.2), (-67.883, 47.104), (-67.79, 47.067), (-67.781, 45.943),
    (-67.751, 45.918), (-67.804, 45.883), (-67.797, 45.86), (-67.755, 45.823), (-67.806, 45.794),
    (-67.806, 45.755), (-67.782, 45.731), (-67.81, 45.73), (-67.803, 45.696), (-67.818, 45.694), (-67.804, 45.678),
    (-67.727, 45.663), (-67.718, 45.668), (-67.735, 45.689), (-67.71, 45.681), (-67.675, 45.631),
    (-67.646, 45.613), (-67.639, 45.625), (-67.608, 45.606), (-67.519, 45.588), (-67.457, 45.604),
    (-67.431, 45.584), (-67.421, 45.55), (-67.435, 45.528), (-67.416, 45.501), (-67.45, 45.51), (-67.45, 45.499),
    (-67.464, 45.508), (-67.468, 45.495), (-67.503, 45.49), (-67.474, 45.425), (-67.419, 45.377),
    (-67.435, 45.365), (-67.425, 45.357), (-67.431, 45.341), (-67.457, 45.325), (-67.46, 45.3), (-67.489, 45.281),
    (-67.439, 45.226), (-67.429, 45.193), (-67.401, 45.178), (-67.405, 45.16), (-67.346, 45.126),
    (-67.296, 45.148), (-67.303, 45.161), (-67.283, 45.192), (-67.227, 45.163), (-67.205, 45.171),
    (-67.159, 45.162), (-67.113, 45.113), (-67.022, 44.954), (-66.969, 44.91),
    (-66.0, 44.6), (-66.0, 48.0), (-82.0, 48.0),
)


def in_canada(lon: float, lat: float) -> bool:
    """Point-in-polygon test against CANADA_OUTLINE (even-odd ray casting)."""
    inside = False
    pts = CANADA_OUTLINE
    x1, y1 = pts[-1]
    for x2, y2 in pts:
        if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
            inside = not inside
        x1, y1 = x2, y2
    return inside


def parse_maxspeed(value: str | None, lonlat: tuple[float, float] | None = None) -> float | None:
    """Parse an OSM maxspeed value to mph.

    "45 mph" -> 45; "80 km/h" / "80 kmh" -> 49.7. A bare number is km/h, as
    OSM defines it ("50" -> 31.1), with one exception: if `lonlat` (where the
    way is) lies in the US, not Canada, and the number is in US_MPH_BARE, it
    is read as mph ("55" -> 55). Without `lonlat` the convention always
    applies. Several values ("35 mph;45 mph") use the first. Non-numeric
    values ("none", "signals", "US:urban") and implausible numbers return None.
    """
    if value is None:
        return None
    s = str(value).strip().lower().split(";")[0].strip()
    m = _SPEED_RE.match(s)
    if not m:
        return None
    v = float(m.group(1))
    unit = m.group(2)
    if unit is None:
        us_mph = lonlat is not None and v in US_MPH_BARE and not in_canada(*lonlat)
        unit = "mph" if us_mph else "km/h"
    if unit in ("km/h", "kmh", "kph"):
        v /= 1.609344
    elif unit == "knots":
        v *= 1.150779
    if not (3.0 <= v <= 90.0):
        return None
    return v


def default_speed(highway: str) -> float:
    return DEFAULT_SPEED_MPH.get(highway, 25.0)


def oneway_direction(highway: str | None, oneway: str | None, junction: str | None = None) -> int | None:
    """1 = only along the way's node order, -1 = only against it, 0 = both,
    None = not routable (reversible / alternating lanes).

    Implied oneway: motorway and motorway_link, and roundabouts
    (junction=roundabout or circular), unless tagged oneway=no.
    """
    o = (oneway or "").strip().lower()
    if o in ("yes", "true", "1"):
        return 1
    if o in ("-1", "reverse"):
        return -1
    if o in ("no", "false", "0"):
        return 0
    if o in ("reversible", "alternating"):
        return None
    if highway in ("motorway", "motorway_link"):
        return 1
    if (junction or "").strip().lower() in ("roundabout", "circular"):
        return 1
    return 0


def is_drivable(tags: dict) -> bool:
    if tags.get("highway") not in DRIVABLE:
        return False
    if tags.get("area") == "yes":
        return False
    for key in ACCESS_KEYS:
        val = tags.get(key)
        if val is not None:
            return val.split(";")[0].strip().lower() not in NO_ACCESS
    return True


# --------------------------------------------------------------------------
# Raw way collection


@dataclass
class Ways:
    """Kept ways, flattened. Way i covers positions offsets[i]:offsets[i+1]."""

    way_id: np.ndarray  # int64 (n_ways)
    highway: list[str]
    name: list[str | None]
    ref: list[str | None]
    surface: list[str | None]
    direction: np.ndarray  # int8: 1, -1, 0
    speed_mph: np.ndarray  # float64
    maxspeed_tagged: np.ndarray  # bool
    offsets: np.ndarray  # int64 (n_ways + 1)
    node_id: np.ndarray  # int64 (n_points)
    lon: np.ndarray  # float64
    lat: np.ndarray  # float64


class WayCollector:
    """Accumulates drivable ways from tag dicts and node lists."""

    def __init__(self) -> None:
        self.way_id: list[int] = []
        self.highway: list[str] = []
        self.name: list[str | None] = []
        self.ref: list[str | None] = []
        self.surface: list[str | None] = []
        self.direction: list[int] = []
        self.speed: list[float] = []
        self.tagged: list[bool] = []
        self.lengths: list[int] = [0]
        self.node_id: list[int] = []
        self.lon: list[float] = []
        self.lat: list[float] = []
        self.skipped = {"not_drivable": 0, "reversible": 0, "too_short": 0, "bad_location": 0}

    def add(self, way_id: int, tags: dict, nodes: list[tuple[int, float, float]]) -> bool:
        if not is_drivable(tags):
            self.skipped["not_drivable"] += 1
            return False
        hw = tags["highway"]
        d = oneway_direction(hw, tags.get("oneway"), tags.get("junction"))
        if d is None:
            self.skipped["reversible"] += 1
            return False
        if len(nodes) < 2:
            self.skipped["too_short"] += 1
            return False
        ms = parse_maxspeed(tags.get("maxspeed"), lonlat=nodes[0][1:])
        self.way_id.append(way_id)
        self.highway.append(hw)
        self.name.append(tags.get("name"))
        self.ref.append(tags.get("ref"))
        self.surface.append(tags.get("surface"))
        self.direction.append(d)
        self.speed.append(ms if ms is not None else default_speed(hw))
        self.tagged.append(ms is not None)
        self.lengths.append(len(nodes))
        for nid, x, y in nodes:
            self.node_id.append(nid)
            self.lon.append(x)
            self.lat.append(y)
        return True

    def finish(self) -> Ways:
        return Ways(
            way_id=np.asarray(self.way_id, dtype=np.int64),
            highway=self.highway,
            name=self.name,
            ref=self.ref,
            surface=self.surface,
            direction=np.asarray(self.direction, dtype=np.int8),
            speed_mph=np.asarray(self.speed, dtype=np.float64),
            maxspeed_tagged=np.asarray(self.tagged, dtype=bool),
            offsets=np.cumsum(np.asarray(self.lengths, dtype=np.int64)),
            node_id=np.asarray(self.node_id, dtype=np.int64),
            lon=np.asarray(self.lon, dtype=np.float64),
            lat=np.asarray(self.lat, dtype=np.float64),
        )


def read_ways(pbf: Path, progress: bool = True) -> tuple[Ways, dict]:
    import osmium
    from osmium.filter import EntityFilter, TagFilter

    col = WayCollector()
    proc = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations("flex_mem")
        .with_filter(EntityFilter(osmium.osm.WAY))
        .with_filter(TagFilter(*[("highway", h) for h in sorted(DRIVABLE)]))
    )
    n = 0
    for w in proc:
        n += 1
        tags = {k: w.tags.get(k) for k in TAG_KEYS}
        try:
            nodes = [(nd.ref, nd.lon, nd.lat) for nd in w.nodes]
        except osmium.InvalidLocationError:
            col.skipped["bad_location"] += 1
            continue
        col.add(w.id, tags, nodes)
        if progress and n % 200_000 == 0:
            sys.stderr.write(f"\r  read {n:,} highway ways, kept {len(col.way_id):,}")
            sys.stderr.flush()
    if progress:
        sys.stderr.write(f"\r  read {n:,} highway ways, kept {len(col.way_id):,}\n")
    return col.finish(), {"highway_ways_read": n, **col.skipped}


# --------------------------------------------------------------------------
# Simplification


def haversine_m(lon1, lat1, lon2, lat2):
    lon1, lat1, lon2, lat2 = map(np.radians, (lon1, lat1, lon2, lat2))
    a = np.sin((lat2 - lat1) / 2) ** 2 + np.cos(lat1) * np.cos(lat2) * np.sin((lon2 - lon1) / 2) ** 2
    return 2 * EARTH_RADIUS_M * np.arcsin(np.sqrt(np.minimum(a, 1.0)))


@dataclass
class Graph:
    """Junction-simplified graph. Edge geometry: points geom_idx[geom_off[e]:geom_off[e+1]]
    of the flat way arrays, already in u -> v order."""

    node_osm_id: np.ndarray
    node_lon: np.ndarray
    node_lat: np.ndarray
    u: np.ndarray
    v: np.ndarray
    edge_way: np.ndarray  # index into Ways
    oneway: np.ndarray  # bool: only u -> v
    length_m: np.ndarray
    geom_off: np.ndarray
    geom_idx: np.ndarray


def simplify(ways: Ways) -> Graph:
    """Split ways at junction nodes. A junction is a way endpoint or a node
    that occurs two or more times across all kept ways."""
    off = ways.offsets
    n_pts = len(ways.node_id)
    n_ways = len(off) - 1
    way_of_pos = np.repeat(np.arange(n_ways), np.diff(off))

    _, inv, cnt = np.unique(ways.node_id, return_inverse=True, return_counts=True)
    is_junc = cnt[inv] >= 2
    is_junc[off[:-1]] = True
    is_junc[off[1:] - 1] = True

    # Segment lengths between consecutive points of the same way.
    seg = np.zeros(n_pts, dtype=np.float64)
    if n_pts > 1:
        same = way_of_pos[1:] == way_of_pos[:-1]
        d = haversine_m(ways.lon[:-1], ways.lat[:-1], ways.lon[1:], ways.lat[1:])
        seg[:-1] = np.where(same, d, 0.0)
    cum = np.concatenate([[0.0], np.cumsum(seg)])  # cum[p] = length up to point p

    jpos = np.flatnonzero(is_junc)
    a, b = jpos[:-1], jpos[1:]
    keep = way_of_pos[a] == way_of_pos[b]
    start, end = a[keep], b[keep]
    edge_way = way_of_pos[start]
    length = cum[end] - cum[start]

    junc_ids = np.unique(ways.node_id[jpos])
    u = np.searchsorted(junc_ids, ways.node_id[start])
    v = np.searchsorted(junc_ids, ways.node_id[end])

    direction = ways.direction[edge_way]
    rev = direction == -1
    u, v = np.where(rev, v, u), np.where(rev, u, v)

    # Geometry point indices, reversed for oneway=-1 edges.
    npts = end - start + 1
    geom_off = np.concatenate([[0], np.cumsum(npts)])
    k = np.arange(geom_off[-1]) - np.repeat(geom_off[:-1], npts)
    geom_idx = np.where(np.repeat(rev, npts), np.repeat(end, npts) - k, np.repeat(start, npts) + k)

    # Node coordinates: take them from the first occurrence of each junction id.
    first = np.full(len(junc_ids), -1, dtype=np.int64)
    jid_idx = np.searchsorted(junc_ids, ways.node_id[jpos])
    first[jid_idx[::-1]] = jpos[::-1]

    return Graph(
        node_osm_id=junc_ids,
        node_lon=ways.lon[first],
        node_lat=ways.lat[first],
        u=u.astype(np.int32),
        v=v.astype(np.int32),
        edge_way=edge_way,
        oneway=direction != 0,
        length_m=length,
        geom_off=geom_off,
        geom_idx=geom_idx,
    )


def largest_scc(n_nodes: int, u: np.ndarray, v: np.ndarray, oneway: np.ndarray) -> np.ndarray:
    """Boolean mask of nodes in the largest strongly connected component."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    two = ~oneway
    tail = np.concatenate([u, v[two]])
    head = np.concatenate([v, u[two]])
    m = coo_matrix((np.ones(len(tail), dtype=np.int8), (tail, head)), shape=(n_nodes, n_nodes)).tocsr()
    _, labels = connected_components(m, directed=True, connection="strong")
    biggest = np.bincount(labels).argmax()
    return labels == biggest


# --------------------------------------------------------------------------
# Save


def edge_table(ways: Ways, g: Graph):
    import pyarrow as pa

    ew = g.edge_way
    speed = ways.speed_mph[ew]
    time_s = free_flow_time(ways, g)

    def pick(col):
        return pa.array([col[i] for i in ew], pa.string()).dictionary_encode()

    return pa.table({
        "u": pa.array(g.u),
        "v": pa.array(g.v),
        "way_id": pa.array(ways.way_id[ew]),
        "name": pick(ways.name),
        "ref": pick(ways.ref),
        "highway": pick(ways.highway),
        "surface": pick(ways.surface),
        "oneway": pa.array(g.oneway),
        "length_m": pa.array(g.length_m),
        "speed_mph": pa.array(speed.astype(np.float32)),
        "maxspeed_tagged": pa.array(ways.maxspeed_tagged[ew]),
        "time_s": pa.array(time_s),
        "lon": pa.LargeListArray.from_arrays(pa.array(g.geom_off.astype(np.int64)), pa.array(ways.lon[g.geom_idx])),
        "lat": pa.LargeListArray.from_arrays(pa.array(g.geom_off.astype(np.int64)), pa.array(ways.lat[g.geom_idx])),
    })


def save_graph(ways: Ways, g: Graph, out_dir: Path) -> dict:
    import pyarrow.parquet as pq

    out_dir.mkdir(parents=True, exist_ok=True)
    lcc = largest_scc(len(g.node_osm_id), g.u, g.v, g.oneway)
    table = edge_table(ways, g)
    pq.write_table(table, out_dir / "edges.parquet", compression="zstd")
    np.savez(out_dir / "nodes.npz", osm_id=g.node_osm_id, lon=g.node_lon, lat=g.node_lat, lcc=lcc)
    return {
        "nodes": int(len(g.node_osm_id)),
        "edges": int(len(g.u)),
        "oneway_edges": int(g.oneway.sum()),
        "total_km": float(g.length_m.sum() / 1000),
        "lcc_nodes": int(lcc.sum()),
        "ways": int(len(ways.way_id)),
        "maxspeed_tagged_km": float(g.length_m[ways.maxspeed_tagged[g.edge_way]].sum() / 1000),
    }


# --------------------------------------------------------------------------
# Delays: traffic controls, junctions and built-up areas
#
# Kept in a separate file, edge_delays.parquet, one row per edges.parquet row
# in the same order, so anything keyed to edge order stays valid; its
# metadata holds a fingerprint of those edges (see `edges_fingerprint`). The travel
# time model is
#
#   time = free_flow * f(group) + a*(signals + crossings/2) + b*stops + d*minor_ends
#
# with f = `motorway` on motorways, `built_up` on other roads in built-up
# areas, and outside them `rural` on trunk, primary and secondary roads and
# `rural_minor` on tertiary and smaller roads (`minor_road`). Seven
# parameters, fitted by `scenic calibrate --fit` (calibrate.py); the values
# below are its output.

DELAY_PARAMS = {
    "motorway": 0.983,     # time factor, motorway and motorway_link
    "rural": 1.087,        # time factor, trunk/primary/secondary outside built-up areas
    "rural_minor": 0.815,  # time factor, tertiary and smaller roads outside built-up areas
    "built_up": 1.072,     # time factor, non-motorway roads in built-up areas
    "signal_s": 23.5,      # per traffic signal (a signalised crossing counts as half)
    "stop_s": 8.55,        # per stop sign
    "minor_end_s": 2.96,   # per junction entered from, or left onto, a lower-class road
}
# A signalised pedestrian crossing or a rail level crossing counts as this
# many traffic signals (on demand / rarely closed, but you slow down).
CROSSING_AS_SIGNALS = 0.5

# Road class rank for the turn proxy, lower = more important. Links share
# their parent's rank but never count as the major road at a junction.
CLASS_RANK = {
    "motorway": 0, "trunk": 1, "primary": 2, "secondary": 3, "tertiary": 4,
    "unclassified": 5, "residential": 6, "living_street": 7,
    "motorway_link": 0, "trunk_link": 1, "primary_link": 2, "secondary_link": 3, "tertiary_link": 4,
}
MOTORWAY_GROUP = frozenset({"motorway", "motorway_link"})
# Roads outside built-up areas that take the `rural` time factor; smaller
# roads (tertiary and below) take `rural_minor`.
MAJOR_GROUP = frozenset({"trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link"})

# Built-up flag: at least this many junctions within this radius of the edge's
# midpoint. A village grid of ~100 m blocks gives 20-30; open country 0-4.
BUILT_UP_RADIUS_M = 300.0
BUILT_UP_MIN_JUNCTIONS = 12
# A signalised crossing this close to a traffic signal belongs to that signal.
CROSSING_MERGE_M = 40.0


@dataclass
class Controls:
    """Traffic-control nodes, sorted by OSM id. `weight` is 1, or 0.5 for a
    sign that faces one direction only (it applies to half the traversals of a
    two-way edge). `kind`: 0 signal, 1 stop, 2 crossing."""

    node_id: np.ndarray  # int64
    kind: np.ndarray  # int8
    weight: np.ndarray  # float64
    all_way: np.ndarray  # bool: stop=all, or a stop that is not at a junction node

    KINDS = ("signal", "stop", "crossing")


def control_kind(tags: dict) -> tuple[int, float, bool] | None:
    """(kind, weight, all_way) for a node's tags, or None if it is not a control."""
    hw = (tags.get("highway") or "").strip().lower()
    directed = any(tags.get(k) not in (None, "", "both")
                   for k in ("direction", "traffic_signals:direction", "stop:direction"))
    w = 0.5 if directed else 1.0
    if hw == "traffic_signals":
        return 0, w, True
    if hw == "stop":
        return 1, w, (tags.get("stop") or "").strip().lower() == "all"
    if hw == "crossing" and "traffic_signals" in (tags.get("crossing") or "").lower():
        return 2, 1.0, True
    if (tags.get("railway") or "").strip().lower() == "level_crossing":
        return 2, 1.0, True
    return None


def make_controls(rows: list[tuple[int, float, float, int, float, bool]]) -> Controls:
    """rows: (osm_id, lon, lat, kind, weight, all_way). Drops signalised
    crossings within CROSSING_MERGE_M of a traffic signal (same intersection)."""
    from scipy.spatial import cKDTree

    if not rows:
        z = np.zeros(0)
        return Controls(z.astype(np.int64), z.astype(np.int8), z, z.astype(bool))
    ids, lon, lat, kind, weight, all_way = (np.asarray(c) for c in zip(*rows))
    keep = np.ones(len(ids), bool)
    sig, cro = kind == 0, kind == 2
    if sig.any() and cro.any():
        lat0 = np.radians(lat.mean())
        xy = np.column_stack([np.radians(lon) * np.cos(lat0), np.radians(lat)]) * EARTH_RADIUS_M
        d, _ = cKDTree(xy[sig]).query(xy[cro], distance_upper_bound=CROSSING_MERGE_M)
        keep[np.flatnonzero(cro)[np.isfinite(d)]] = False
    ids, kind, weight, all_way = ids[keep], kind[keep], weight[keep], all_way[keep]
    order = np.argsort(ids, kind="stable")
    ids, kind, weight, all_way = ids[order], kind[order], weight[order], all_way[order]
    first = np.ones(len(ids), bool)  # one control per node: first kind wins
    first[1:] = ids[1:] != ids[:-1]
    return Controls(ids[first].astype(np.int64), kind[first].astype(np.int8),
                    weight[first].astype(np.float64), all_way[first].astype(bool))


def read_controls(pbf: Path) -> Controls:
    import osmium
    from osmium.filter import KeyFilter

    rows = []
    proc = osmium.FileProcessor(str(pbf), osmium.osm.NODE).with_filter(KeyFilter("highway", "railway"))
    for n in proc:
        tags = {k: n.tags.get(k) for k in ("highway", "railway", "stop", "crossing", "direction",
                                           "traffic_signals:direction", "stop:direction")}
        ck = control_kind(tags)
        if ck is not None:
            rows.append((n.id, n.location.lon, n.location.lat, *ck))
    return make_controls(rows)


def edge_delay_features(ways: Ways, g: Graph, controls: Controls, project=None) -> dict[str, np.ndarray]:
    """Per-edge counts for the delay model, aligned with the graph's edges.

    A control on an interior point counts in full (times its weight). A
    control on an end junction counts half on each edge touching it, so a
    route passing through the junction pays it once. A two-way stop on a
    junction node (not stop=all) only counts on edges below the junction's top
    class. `minor_ends` adds 0.5 for each end at a junction (3+ edges) where
    the edge meets a road of higher class (turning onto or off a bigger road,
    or crossing it).
    Motorway-group edges get no delays.

    `project` turns (lon, lat) arrays into metres for the junction density; the
    default scales longitude at the mean latitude, which is right for one state
    but not from Maryland to Maine.
    """
    n_e = len(g.u)
    npts = np.diff(g.geom_off)
    edge_of_pt = np.repeat(np.arange(n_e), npts)
    k = np.arange(len(g.geom_idx)) - np.repeat(g.geom_off[:-1], npts)
    is_end = (k == 0) | (k == np.repeat(npts - 1, npts))
    end_node = np.where(k == 0, np.repeat(g.u, npts), np.repeat(g.v, npts))

    hw = np.asarray(ways.highway, dtype=object)[g.edge_way]
    rank = np.array([CLASS_RANK.get(h, 7) for h in hw], dtype=np.int16)
    is_link = np.array([h.endswith("_link") for h in hw])
    no_delay = np.array([h in MOTORWAY_GROUP for h in hw])

    # Top and bottom class (lowest and highest rank) of non-link edges at each junction.
    n_nodes = len(g.node_osm_id)
    top = np.full(n_nodes, 99, dtype=np.int16)
    bottom = np.full(n_nodes, -1, dtype=np.int16)
    main = ~is_link
    for ends in (g.u[main], g.v[main]):
        np.minimum.at(top, ends, rank[main])
        np.maximum.at(bottom, ends, rank[main])

    out = {name: np.zeros(n_e) for name in ("signals", "stops", "crossings")}
    pt_node = ways.node_id[g.geom_idx]
    if len(controls.node_id):
        i = np.minimum(np.searchsorted(controls.node_id, pt_node), len(controls.node_id) - 1)
        hit = np.flatnonzero(controls.node_id[i] == pt_node)
        c = i[hit]
        e = edge_of_pt[hit]
        end = is_end[hit]
        w = controls.weight[c] * np.where(end, 0.5, 1.0)
        # Two-way stop on a junction: only the minor approaches stop (all of
        # them if every road there has the same class).
        n_hit = end_node[hit]
        minor_here = rank[e] > top[n_hit]
        all_same = bottom[n_hit] <= top[n_hit]
        stop_ok = ~end | controls.all_way[c] | minor_here | all_same
        w = np.where((controls.kind[c] == 1) & ~stop_ok, 0.0, w)
        for kind, name in enumerate(Controls.KINDS):
            m = controls.kind[c] == kind
            out[name + "s"] = np.bincount(e[m], weights=w[m], minlength=n_e)

    deg = np.bincount(g.u, minlength=n_nodes) + np.bincount(g.v, minlength=n_nodes)
    minor_u = (rank > top[g.u]) & ~is_link & (deg[g.u] >= 3)
    minor_v = (rank > top[g.v]) & ~is_link & (deg[g.v] >= 3)
    out["minor_ends"] = 0.5 * minor_u + 0.5 * minor_v
    for name in out:
        out[name][no_delay] = 0.0

    # Built-up: junction density around the edge's midpoint.
    from scipy.spatial import cKDTree

    lat0 = np.radians(g.node_lat.mean())

    def proj(lon, lat):
        if project is not None:
            return np.column_stack(project(lon, lat))
        return np.column_stack([np.radians(lon) * np.cos(lat0), np.radians(lat)]) * EARTH_RADIUS_M

    mid = g.geom_idx[(g.geom_off[:-1] + g.geom_off[1:] - 1) // 2]
    tree = cKDTree(proj(g.node_lon, g.node_lat))
    density = tree.query_ball_point(proj(ways.lon[mid], ways.lat[mid]), BUILT_UP_RADIUS_M,
                                    return_length=True, workers=-1)
    out["junctions_300m"] = density.astype(np.int32)
    out["built_up"] = density >= BUILT_UP_MIN_JUNCTIONS
    out["motorway"] = no_delay
    out["minor_road"] = np.array([h not in MAJOR_GROUP for h in hw]) & ~no_delay
    return out


def delayed_time(free_s: np.ndarray, feats: dict[str, np.ndarray], params: dict | None = None) -> np.ndarray:
    """Travel time in seconds per edge under the delay model."""
    p = {**DELAY_PARAMS, **(params or {})}
    mw = np.asarray(feats["motorway"], bool)
    bu = np.asarray(feats["built_up"], bool)
    minor = np.asarray(feats["minor_road"], bool)
    factor = np.where(mw, p["motorway"], np.where(bu, p["built_up"],
                                                  np.where(minor, p["rural_minor"], p["rural"])))
    signals = np.asarray(feats["signals"]) + CROSSING_AS_SIGNALS * np.asarray(feats["crossings"])
    return (np.asarray(free_s, dtype=np.float64) * factor + p["signal_s"] * signals
            + p["stop_s"] * feats["stops"] + p["minor_end_s"] * feats["minor_ends"])


DELAY_COLUMNS = ("signals", "stops", "crossings", "minor_ends", "junctions_300m", "built_up", "motorway",
                 "minor_road")


def delay_table(feats: dict[str, np.ndarray], free_s: np.ndarray, params: dict | None = None):
    import pyarrow as pa

    cols = {name: pa.array(feats[name]) for name in DELAY_COLUMNS}
    cols["free_time_s"] = pa.array(np.asarray(free_s, dtype=np.float64))
    cols["time_s"] = pa.array(delayed_time(free_s, feats, params))
    return pa.table(cols)


# edge_delays.parquet records a fingerprint of the edges it was built for:
# a hash over these edges.parquet columns, in row order. Readers compare it
# with the current edges.parquet, so a rebuilt or reordered graph is caught
# even when its row count is unchanged.
FINGERPRINT_COLUMNS = ("u", "v", "way_id", "length_m")
FINGERPRINT_KEY = b"edges_fingerprint"


def edges_fingerprint(edges) -> str:
    """Ordered fingerprint of an edges table (any object with .column(name),
    e.g. a pyarrow Table holding FINGERPRINT_COLUMNS)."""
    h = hashlib.sha256()
    h.update(len(edges.column("u")).to_bytes(8, "little"))
    for name, dtype in zip(FINGERPRINT_COLUMNS, ("<i8", "<i8", "<i8", "<f8")):
        h.update(np.ascontiguousarray(edges.column(name).to_numpy(), dtype=dtype).tobytes())
    return h.hexdigest()


def read_edges_fingerprint(graph_dir: Path) -> str:
    import pyarrow.parquet as pq

    return edges_fingerprint(pq.read_table(Path(graph_dir) / "edges.parquet", columns=list(FINGERPRINT_COLUMNS)))


def read_edge_delays(path: Path, fingerprint: str, columns: list[str] | None = None):
    """Read edge_delays.parquet, checking it was built for the edges whose
    fingerprint is given. Raises ValueError if not."""
    import pyarrow.parquet as pq

    path = Path(path)
    stored = (pq.read_schema(path).metadata or {}).get(FINGERPRINT_KEY)
    if stored is None:
        raise ValueError(f"{path} does not record which edges.parquet it was built for; "
                         "rerun `scenic calibrate --features`")
    if stored.decode() != fingerprint:
        raise ValueError(f"{path} was built for a different edges.parquet (rebuilt or reordered "
                         "since); rerun `scenic calibrate --features`")
    missing = [c for c in (*DELAY_COLUMNS, "free_time_s", "time_s") if c not in pq.read_schema(path).names]
    if missing:
        raise ValueError(f"{path} lacks {', '.join(missing)} (written by an older version); "
                         "rerun `scenic calibrate --features`")
    return pq.read_table(path, columns=columns)


def write_edge_delays(feats: dict[str, np.ndarray], free_s: np.ndarray, out_dir: Path,
                      params: dict | None = None, fingerprint: str | None = None) -> Path:
    """Write edge_delays.parquet. `fingerprint` identifies the edges the
    features were computed for; by default, the edges.parquet in `out_dir`."""
    import pyarrow.parquet as pq

    p = {**DELAY_PARAMS, **(params or {})}
    table = delay_table(feats, free_s, p)
    if fingerprint is None:
        edges = pq.read_table(Path(out_dir) / "edges.parquet", columns=list(FINGERPRINT_COLUMNS))
        if edges.num_rows != table.num_rows:
            raise ValueError(f"{table.num_rows} delay rows for {edges.num_rows} edges in {out_dir}")
        fingerprint = edges_fingerprint(edges)
    meta = {b"delay_params": json.dumps(p).encode(), FINGERPRINT_KEY: fingerprint.encode()}
    path = Path(out_dir) / "edge_delays.parquet"
    pq.write_table(table.replace_schema_metadata(meta), path, compression="zstd")
    return path


def free_flow_time(ways: Ways, g: Graph) -> np.ndarray:
    return g.length_m / (ways.speed_mph[g.edge_way] * MPH_TO_MS)


def build_edge_delays(pbf: Path | None = None, graph_dir: Path | None = None,
                      params: dict | None = None) -> dict[str, np.ndarray]:
    """Compute delay features for an existing edges.parquet without rewriting
    it: re-read and re-simplify the ways (deterministic), check the edges
    match row for row, then write edge_delays.parquet. Returns the features
    plus `free_time_s`."""
    import pyarrow.parquet as pq

    pbf = pbf or data_dir() / "raw" / "new-york-latest.osm.pbf"
    graph_dir = Path(graph_dir or data_dir() / "graph")
    ways, _ = read_ways(pbf)
    g = simplify(ways)
    t = pq.read_table(graph_dir / "edges.parquet", columns=[*FINGERPRINT_COLUMNS, "time_s"])
    if t.num_rows != len(g.u):
        raise RuntimeError(f"edges.parquet has {t.num_rows} rows, rebuilt graph {len(g.u)}; rebuild the graph")
    for name, mine in (("u", g.u), ("v", g.v), ("way_id", ways.way_id[g.edge_way])):
        if not np.array_equal(t.column(name).to_numpy(), mine):
            raise RuntimeError(f"edges.parquet column {name} differs from the PBF; rebuild the graph")
    feats = edge_delay_features(ways, g, read_controls(pbf))
    free_s = t.column("time_s").to_numpy()
    write_edge_delays(feats, free_s, graph_dir, params, edges_fingerprint(t))
    return {**feats, "free_time_s": free_s}


def reapply_edge_delays(graph_dir: Path | None = None, params: dict | None = None) -> Path:
    """Recompute time_s in edge_delays.parquet from its stored features (no
    PBF read), e.g. after DELAY_PARAMS changes."""
    graph_dir = Path(graph_dir or data_dir() / "graph")
    fp = read_edges_fingerprint(graph_dir)
    d = read_edge_delays(graph_dir / "edge_delays.parquet", fp)
    feats = {c: d.column(c).to_numpy() for c in DELAY_COLUMNS}
    return write_edge_delays(feats, d.column("free_time_s").to_numpy(), graph_dir, params, fp)


def peak_rss_mb() -> float:
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r / 1e6 if sys.platform == "darwin" else r / 1e3  # bytes on macOS, KiB on Linux


def build_graph(pbf: Path | None = None, out_dir: Path | None = None) -> dict:
    pbf = pbf or data_dir() / "raw" / "new-york-latest.osm.pbf"
    out_dir = out_dir or data_dir() / "graph"
    t0 = time.monotonic()
    print(f"reading {pbf}")
    ways, read_stats = read_ways(pbf)
    t1 = time.monotonic()
    print(f"  {len(ways.way_id):,} drivable ways, {len(ways.node_id):,} points ({t1 - t0:.1f} s)")
    g = simplify(ways)
    t2 = time.monotonic()
    print(f"  simplified to {len(g.node_osm_id):,} nodes, {len(g.u):,} edges ({t2 - t1:.1f} s)")
    stats = save_graph(ways, g, out_dir)
    feats = edge_delay_features(ways, g, read_controls(pbf))
    write_edge_delays(feats, free_flow_time(ways, g), out_dir)
    t3 = time.monotonic()
    report = {
        "pbf": str(pbf),
        **stats,
        "read": read_stats,
        "seconds": {"read": round(t1 - t0, 1), "simplify": round(t2 - t1, 1),
                    "save": round(t3 - t2, 1), "total": round(t3 - t0, 1)},
        "peak_rss_mb": round(peak_rss_mb(), 1),
    }
    (out_dir / "build_report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    return report
