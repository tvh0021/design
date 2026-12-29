"""Local map server for Maps for Wanderers, the scenic route planner
(docs/WEB.md). The same page also runs as a static demo with preset routes
(`scenic.web.demo`, docs/PUBLISH.md).

`scenic serve` binds to 127.0.0.1 only, loads the `Context` once in a
background thread and serves a single-page Leaflet app from `static/`.

API (JSON in and out; POST bodies must be application/json):

    GET  /api/health         {"status": "loading" | "ready" | "error", ...}
    POST /api/geocode        {"q": "Watkins Glen"} -> {"results": [{name, lat, lon, type}]}
    POST /api/route          {"from": [lat, lon], "to": [lat, lon]} -> routes, picks, moments
    POST /api/loop           {"start": [lat, lon], "minutes": 120, "steer": ...} -> loops, moments
    POST /api/loop/features  {"start": [lat, lon], "minutes": 120, "q": ...} -> local scenic features
    POST /api/waypoints      {"id": search id, "key": route key} -> Google Maps link

Searches and waypoint reductions share one lock: `Context` and the
waypoint index cache are not known to be thread-safe.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import re
import socketserver
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

import numpy as np

HOST = "127.0.0.1"  # never anything else: the server has no authentication
DEFAULT_PORT = 8765
STATIC_DIR = Path(__file__).resolve().parent / "static"

# New York State, (south, west, north, east). Points outside are refused
# before snapping; the snap limit catches points inside the box but off the
# graph (Pennsylvania, Vermont, Ontario, open water).
NY_BBOX = (40.4961, -79.7624, 45.0159, -71.8562)
NEW_YORK = {"name": "New York State", "bbox": NY_BBOX}
MAX_SNAP_M = 2000.0
MAX_POINTS = 5000  # per route, after simplification
BASE_TOL_DEG = 5e-6  # ~0.5 m: drops collinear points without visible change
KEEP_RESULTS = 8  # searches kept for /api/waypoints

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
USER_AGENT = "maps-for-wanderers/0.1 (personal research project)"
GEOCODE_INTERVAL_S = 1.0  # Nominatim usage policy: at most 1 request per second
MAX_QUERY = 200

# Single-link cap comes from `waypoints.editable_waypoint_cap` (7 intermediate
# waypoints = 9 stops, keeping every link below Google Maps' 10-stop edit lock).
WAYPOINT_OPTS = {"max_waypoints": 7, "follow_target": 0.9}


class ApiError(Exception):
    """An error for the page. `point` ("from" or "to") names the pin the
    message is about, so the page can tint it."""

    def __init__(self, status: int, message: str, point: str | None = None, code: str | None = None,
                 **numbers):
        super().__init__(message)
        self.status = status
        self.message = message
        self.point = point
        self.code = code  # machine-readable kind, e.g. "snap_far"
        self.numbers = numbers  # raw values the page formats in its own units (snap_m, limit_m)

    def payload(self) -> dict:
        out = {"error": self.message}
        if self.point:
            out["point"] = self.point
        if self.code:
            out["code"] = self.code
        out.update(self.numbers)
        return out


# --------------------------------------------------------------------------
# Geocoding (Nominatim, rate limited, cached on disk)


def default_cache_dir() -> Path:
    return Path.home() / ".cache" / "scenic-web"


def load_region(graph_dir: Path | None = None) -> dict:
    """The area the route data covers: region.json beside the graph folder
    (written by scenic.region), else New York."""
    from .. import data_dir

    path = (Path(graph_dir).parent if graph_dir else data_dir()) / "region.json"
    if not path.is_file():
        return NEW_YORK
    r = json.loads(path.read_text(encoding="utf-8"))
    return {k: r[k] for k in ("name", "bbox", "states", "s_breaks", "s_grid")}


def title_area(region: dict) -> str:
    """The area as the page's heading gives it; `name` is what fits inside a sentence."""
    return {"the Northeast": "the northeastern United States"}.get(region["name"], region["name"])


def states_text(region: dict) -> str:
    """The states on the map, for the foot of the page."""
    states = region.get("states", {"NY": "New York"})
    names = sorted(name for code, name in states.items() if code != "DC") + ["Washington, DC"] * ("DC" in states)
    return ", ".join(names[:-1]) + (", and " if len(names) > 1 else "") + names[-1]


def _nominatim_fetch(query: str, bbox=NY_BBOX) -> list:
    """One Nominatim search. Sends the query, the map's box and the project's
    User-Agent; nothing that identifies a person."""
    s, w, n, e = bbox
    params = {"q": query, "format": "jsonv2", "countrycodes": "us", "limit": "5",
              "viewbox": f"{w},{n},{e},{s}", "bounded": "1"}
    req = urllib.request.Request(f"{NOMINATIM_URL}?{urllib.parse.urlencode(params)}",
                                 headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode("utf-8"))


_NAME_TAILS = (", New York, United States", ", United States")


def clean_place_name(name: str, tails=_NAME_TAILS) -> str:
    """Drop the trailing ", New York, United States" (or ", United States")
    that Nominatim puts on every name inside the search box."""
    for tail in tails:
        if name.endswith(tail) and len(name) > len(tail):
            return name[: -len(tail)]
    return name


class Geocoder:
    """Place search through Nominatim, at most one request per
    `min_interval` seconds across all threads, with answers cached on disk
    by normalised query. `fetch`, `clock` and `sleep` are injectable for
    tests."""

    def __init__(self, cache_dir: Path | None = None, fetch: Callable[[str], list] | None = None,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
                 min_interval: float = GEOCODE_INTERVAL_S, region: dict = NEW_YORK):
        # On a map of several states names keep their state, and answers have their own
        # cache: the same query has other answers inside another box.
        many = "states" in region
        self.cache_dir = Path(cache_dir or default_cache_dir()) / ("geocode-states" if many else "geocode")
        self.tails = (", United States",) if many else _NAME_TAILS
        self.fetch = fetch or (lambda q: _nominatim_fetch(q, region["bbox"]))
        self.clock = clock
        self.sleep = sleep
        self.min_interval = min_interval
        self._lock = threading.Lock()
        self._last: float | None = None

    @staticmethod
    def normalise(q: str) -> str:
        return re.sub(r"\s+", " ", q).strip().lower()

    def _path(self, key: str) -> Path:
        return self.cache_dir / (hashlib.sha256(key.encode("utf-8")).hexdigest()[:32] + ".json")

    def _read_cache(self, path: Path) -> list[dict] | None:
        """Cached results, or None (a miss) if the file is missing, not
        JSON, or not shaped like {"results": [{name, lat, lon, type}]}."""
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            return None
        results = data.get("results") if isinstance(data, dict) else None
        if not isinstance(results, list):
            return None
        out = []
        for r in results:
            if not (isinstance(r, dict) and isinstance(r.get("name"), str) and isinstance(r.get("type", ""), str)):
                return None
            lat, lon = r.get("lat"), r.get("lon")
            if not all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)
                       for x in (lat, lon)):
                return None
            out.append({"name": clean_place_name(r["name"], self.tails), "lat": float(lat), "lon": float(lon),
                        "type": r.get("type", "")})
        return out

    def _write_cache(self, path: Path, key: str, results: list[dict]) -> None:
        """Atomic write through a unique temp file in the cache directory.
        Called with the lock held."""
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_dir, prefix=path.stem + ".", suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump({"q": key, "results": results}, f)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def search(self, q: str) -> list[dict]:
        key = self.normalise(q)
        if not key:
            raise ApiError(400, "Type a place name, or click the map.")
        if len(key) > MAX_QUERY:
            raise ApiError(400, f"That place name is over {MAX_QUERY} characters. Try a shorter one.")
        path = self._path(key)
        hit = self._read_cache(path)
        if hit is not None:
            return hit
        with self._lock:
            hit = self._read_cache(path)  # another thread may have fetched it while we waited
            if hit is not None:
                return hit
            if self._last is not None:
                wait = self.min_interval - (self.clock() - self._last)
                if wait > 0:
                    self.sleep(wait)
            try:
                raw = self.fetch(key)
            except Exception as exc:  # network, HTTP or JSON errors
                raise ApiError(502, f"Place search failed ({exc}). Try again in a few seconds, "
                                    "or click the map instead.") from exc
            finally:
                self._last = self.clock()
            results = []
            for r in raw if isinstance(raw, list) else []:
                try:
                    results.append({"name": clean_place_name(str(r.get("display_name", "")), self.tails),
                                    "lat": round(float(r["lat"]), 5), "lon": round(float(r["lon"]), 5),
                                    "type": str(r.get("type", ""))})
                except (AttributeError, KeyError, TypeError, ValueError):
                    continue
            self._write_cache(path, key, results)
        return results


# --------------------------------------------------------------------------
# Route payloads


def s_breaks(g, S: np.ndarray, n: int = 5) -> list[float]:
    """Inner class breaks for colouring by S: length-weighted quantiles of
    S over the whole graph, so each class holds about 1/n of the road km."""
    S = np.asarray(S, dtype=np.float64)
    if len(S) == 0:
        return [round(k / n, 3) for k in range(1, n)]
    w = np.asarray(g.length_m, dtype=np.float64)
    order = np.argsort(S)
    cw = np.cumsum(w[order])
    cw /= cw[-1] if cw[-1] > 0 else 1.0
    out = []
    for k in range(1, n):
        out.append(round(float(S[order][min(np.searchsorted(cw, k / n), len(S) - 1)]), 3))
    return out


def s_grid(g, S: np.ndarray, n: int = 1000) -> np.ndarray:
    """S at every 1/n of the road length (length-weighted quantiles), for
    turning a route's mean S into "scenier than p % of NY road miles"."""
    S = np.asarray(S, dtype=np.float64)
    if len(S) == 0:
        return np.linspace(0.0, 1.0, n + 1)
    w = np.asarray(g.length_m, dtype=np.float64)
    order = np.argsort(S)
    cw = np.cumsum(w[order])
    cw /= cw[-1] if cw[-1] > 0 else 1.0
    idx = np.minimum(np.searchsorted(cw, np.linspace(0.0, 1.0, n + 1)), len(S) - 1)
    return S[order][idx]


def s_percentile(grid: np.ndarray | None, x: float) -> int | None:
    """Share of road length (0-100) with S below `x`."""
    if grid is None or len(grid) < 2:
        return None
    k = np.searchsorted(grid, x, side="left")  # grid points strictly below x
    return int(round(100 * min(max(k - 1, 0), len(grid) - 1) / (len(grid) - 1)))


def moment_minutes(ctx, sr) -> dict[int, float]:
    """Minutes from the start of the route to each moment it passes.

    `passed_moments` places a moment found through its member edge at that
    edge's midpoint, which is fine for scoring but can be minutes off on a
    long edge. For display, read the time where the route meets the moment
    (`scenic.search.moment_stops`), interpolated within the edge driven."""
    from ..search import moment_stops, passed_moments

    ids, _ = passed_moments(sr.route, ctx.g, ctx.moments, ctx.cfg)
    stops = moment_stops(sr.route, ctx.g, ctx.moments, ids, ctx.cfg["moment_radius_m"])
    return {i: s.minutes for i, s in stops.items()}


def _simplify(pts: np.ndarray, tol: float) -> np.ndarray:
    """Indices of the points Douglas-Peucker keeps. Each point carries its
    index as Z, which the simplifier passes through and never measures."""
    n = len(pts)
    if n <= 2 or tol <= 0:
        return np.arange(n)
    import shapely

    line = shapely.linestrings(np.column_stack([pts, np.arange(n)]))
    kept = shapely.get_coordinates(shapely.simplify(line, tol, preserve_topology=False), include_z=True)
    return kept[:, 2].astype(np.int64)


def _point_minutes(g, edges: np.ndarray, geom: np.ndarray, ends: np.ndarray | None) -> np.ndarray:
    """Drive time in minutes from the start to every geometry point: exact at
    each junction, by distance within an edge."""
    from ..search import _to5070

    x, y = _to5070(geom[:, 0], geom[:, 1])
    cum = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(x), np.diff(y)))])
    cum_s = np.concatenate([[0.0], np.cumsum(np.asarray(g.time_s, dtype=np.float64)[edges])])
    if ends is None:  # geometry does not follow the edges: spread the time by distance
        return cum / max(cum[-1], 1e-9) * cum_s[-1] / 60
    knots = np.concatenate([[0], ends])
    out = np.interp(cum, cum[knots], cum_s) / 60
    out[knots] = cum_s / 60  # np.interp is ambiguous where an edge has no length
    return np.maximum.accumulate(out)


def run_reasons(ctx, edges: np.ndarray, spans: list[tuple[int, int]]) -> list[list] | None:
    """Per span of consecutive edges, [reason, name]: the signal that adds most
    to the raw score over it (time-weighted; `scenic.search.REASONS`), and for
    water the named lake or river whose moments cover most of it, or None.

    The score also has bonuses, penalties and smoothing on top of the raw
    sum, so this says what a stretch is mostly scored for, not a share. None
    when scores.parquet carries no signals."""
    from ..search import REASONS

    if ctx.parts is None:
        return None
    mom = ctx.moments
    t = np.asarray(ctx.g.time_s, dtype=np.float64)
    out = []
    for a, b in spans:
        e = edges[a:b]
        why = REASONS[int(np.argmax(np.nan_to_num(ctx.parts[e]).T @ np.maximum(t[e], 1e-6)))]
        name = None
        if why == "water" and mom.feature is not None:
            length: dict[str, float] = {}
            for k, i in zip(e, mom.of_edge[e]):
                if i >= 0 and mom.type[i] == "water" and mom.feature[i]:
                    f = str(mom.body[i] or mom.feature[i])
                    length[f] = length.get(f, 0.0) + float(ctx.g.length_m[k])
            name = max(length, key=length.get) if length else None
        out.append([why, name])
    return out


def route_display(g, S: np.ndarray, sr, breaks: list[float], max_points: int = MAX_POINTS) -> dict:
    """Display geometry of one route: [[lat, lon], ...] with 5 decimals,
    `minutes_at` (drive time from the start to each of those points) and
    `runs` [[first point, last point, S class], ...] over consecutive edges in
    the same class. Each run is simplified on its own, so run ends stay
    exact; the tolerance doubles from ~0.5 m until the route has at most
    `max_points` points. `spans` gives each run's [first, last) edges."""
    from ..search import edge_point_ends

    edges = np.asarray(sr.edges, dtype=np.int64)
    geom = np.asarray(sr.route.geometry, dtype=np.float64).reshape(-1, 2)  # (lon, lat)
    if len(edges) == 0 or len(geom) == 0:
        return {"line": [], "minutes_at": [], "runs": [], "spans": [], "points_raw": int(len(geom))}
    cls = np.searchsorted(np.asarray(breaks, dtype=np.float64), np.asarray(S, dtype=np.float64)[edges], side="right")
    end = edge_point_ends(g, edges)  # edge k spans geometry points [start[k], end[k]]
    follows = end[-1] == len(geom) - 1
    minutes = _point_minutes(g, edges, geom, end if follows else None)
    if follows:
        start = np.concatenate([[0], end[:-1]])
        cut = np.flatnonzero(np.diff(cls) != 0) + 1
        groups = np.split(np.arange(len(cls)), cut)
        spans = [(int(gr[0]), int(gr[-1]) + 1) for gr in groups]
        pieces = [(int(start[a]), int(end[b - 1]), int(cls[a])) for a, b in spans]
    else:  # one run for the whole route
        spans = [(0, len(edges))]
        pieces = [(0, len(geom) - 1, int(np.round(np.median(cls))))]

    tol = BASE_TOL_DEG
    while True:
        keep: list[np.ndarray] = []  # indices into geom
        runs: list[list[int]] = []
        n = 0
        for a, b, c in pieces:
            idx = a + _simplify(geom[a:b + 1], tol)
            first = n - 1 if keep else 0
            if keep:
                idx = idx[1:]
            keep.append(idx)
            n += len(idx)
            runs.append([first, n - 1, c])
        if n <= max_points or tol > 0.05:
            break
        tol *= 2
    at = np.concatenate(keep)
    return {"line": [[round(float(y), 5), round(float(x), 5)] for x, y in geom[at]],
            "minutes_at": [round(float(m), 2) for m in minutes[at]], "runs": runs, "spans": spans,
            "points_raw": int(len(geom)), "tolerance_deg": tol}


def stop_groups(moments: list[dict]) -> list[dict]:
    """Runs of consecutive stops (in drive order) at the same named feature,
    for the stop list: [{"first": i, "last": j, "feature": name or None}],
    covering every stop once. A stop with no feature is a run of its own.
    Bays group under their parent water body (`parent_feature`)."""
    groups: list[dict] = []
    for i, m in enumerate(moments):
        f = m.get("parent_feature") or m.get("feature")
        if f and groups and groups[-1]["feature"] == f and groups[-1]["last"] == i - 1:
            groups[-1]["last"] = i
        else:
            groups.append({"first": i, "last": i, "feature": f or None})
    return groups


def _label(budget: float) -> str:
    return f"+{round((budget - 1) * 100)}%"


def _route_entry(ctx, key: str, labels: list[str], role: int, sr, breaks: list[float],
                 grid: np.ndarray | None = None, max_points: int = MAX_POINTS) -> dict:
    from ..search import describe, moment_stops

    mom = ctx.moments
    stops = moment_stops(sr.route, ctx.g, mom, sr.moments, ctx.cfg["moment_radius_m"])
    d = describe(ctx, sr, stops)
    disp = route_display(ctx.g, ctx.S, sr, breaks, max_points=max_points)
    at = {i: st.minutes for i, st in stops.items()}
    feat = getattr(ctx.moments, "feature", None)
    body = getattr(ctx.moments, "body", feat)
    moments = [{**m, "min_along": round(at[m["id"]], 1) if m["id"] in at else None,
                "feature": (str(feat[m["id"]]) if feat is not None and feat[m["id"]] else None),
                "parent_feature": (str(body[m["id"]]) if body is not None and body[m["id"]] else None)}
               for m in d["moments"]]
    # drive order: projected minutes, stops without a time keep their place at the end
    moments.sort(key=lambda m: (m["min_along"] is None, m["min_along"] or 0.0))
    # every named water body, gorge or landmark on the way, credited or not: "adds X" must not
    # name something the fastest route drives past too
    passes = list(dict.fromkeys(str(body[i]) for i in sr.passed if body is not None and body[i]))
    return {
        "key": key, "labels": labels, "role": role, "origin": d["origin"],
        "minutes": d["minutes"], "ratio": d["ratio"], "km": d["km"],
        "scenic_minutes": d["scenic_minutes"], "mean_S": d["mean_S"],
        "mean_S_pct": s_percentile(grid, d["mean_S"]), "moment_points": d["moment_points"],
        "score": d["score"], "roads": [[lab, km] for lab, km in d["roads"]],
        "moments": moments, "stop_groups": stop_groups(moments), "moments_passed": d["moments_passed"],
        "passes": passes,
        "line": disp["line"], "minutes_at": disp["minutes_at"], "runs": disp["runs"],
        "reasons": run_reasons(ctx, np.asarray(sr.edges, dtype=np.int64), disp["spans"]),
        "points_raw": disp["points_raw"],
    }


def route_payload(ctx, res, breaks: list[float], grid: np.ndarray | None = None,
                  max_points: int = MAX_POINTS) -> tuple[dict, dict]:
    """The fastest route and the budget picks, one entry per distinct edge
    path (identical picks share an entry and list every label). `role` is
    the index of the entry's first label: 0 for the fastest route, k for
    the k-th budget. Also returns {key: ScenicRoute}."""
    rows = [("fastest", res.fastest)] + [(_label(b), sr) for b, sr in sorted(res.picks.items())]
    by_key: dict[bytes, dict] = {}
    routes: list[dict] = []
    srs: dict = {}
    for role, (label, sr) in enumerate(rows):
        k = np.asarray(sr.edges, dtype=np.int64).tobytes()
        if k in by_key:
            by_key[k]["labels"].append(label)
            continue
        entry = _route_entry(ctx, f"r{len(routes)}", [label], role, sr, breaks, grid, max_points)
        by_key[k] = entry
        routes.append(entry)
        srs[entry["key"]] = sr
    return {"routes": routes}, srs


def loop_payload(ctx, res, breaks: list[float], grid: np.ndarray | None = None,
                 max_points: int = MAX_POINTS) -> tuple[dict, dict]:
    """Up to 3 scenic loops, best first (`role` 1..3, never 0)."""
    routes: list[dict] = []
    srs: dict = {}
    for idx, lr in enumerate(res.picks):
        key = f"r{idx}"
        entry = _route_entry(ctx, key, [lr.label], idx + 1, lr, breaks, grid, max_points)
        entry.update({
            "direction": lr.direction,
            "bearing": round(lr.bearing, 1) if lr.bearing is not None else None,
            "off_deg": round(lr.off_deg, 1) if lr.off_deg is not None else None,
            "stem_km": round(lr.stem_km, 1),
            "tier": int(lr.tier),
            "anchor_point": [round(x, 5) for x in lr.anchor_at] if lr.anchor_at is not None else None,
        })
        routes.append(entry)
        srs[key] = lr
    return {"routes": routes}, srs


# --------------------------------------------------------------------------
# Application state and handlers

_POINT_WORDS = {
    "from": ("start", "A"),
    "to": ("end", "B"),
    "start": ("start", "the start pin"),
    "anchor": ("anchor", "the anchor pin"),
}


class App:
    """State shared by the request threads: the Context (loaded once), the
    last few searches, waypoint results and the geocoder."""

    def __init__(self, ctx=None, loader: Callable[[], object] | None = None, geocoder: Geocoder | None = None,
                 search_fn=None, loops_fn=None, waypoints_fn=None, max_points: int = MAX_POINTS,
                 loop_cfg: dict | None = None, search_budget_s: float | None = None, region: dict = NEW_YORK):
        from ..loop import loop_config

        self.ctx = ctx
        self.loader = loader
        self.region = region  # see load_region
        self.geocoder = geocoder or Geocoder(region=region)
        self.status = "ready" if ctx is not None else ("loading" if loader else "error")
        self.error: str | None = None if (ctx is not None or loader) else "no context"
        self.load_s: float | None = None
        self.breaks: list[float] | None = None
        self.grid: np.ndarray | None = None
        if ctx is not None:
            self.breaks, self.grid = self._scale(ctx)
        self.lock = threading.Lock()  # one search or waypoint reduction at a time
        self.results: OrderedDict[str, dict] = OrderedDict()
        self._rlock = threading.Lock()  # guards `results`
        self._search = search_fn
        self._loops = loops_fn
        self._waypoints = waypoints_fn
        self.max_points = max_points  # per route in the payload (the static demo uses fewer)
        # A-to-B searches stop adding candidates after this long and answer with the best
        # found so far, marked "partial" (public mode on a slow machine); None = never
        self.search_budget_s = search_budget_s
        self.loop_cfg = loop_config(loop_cfg)

    # ---- loading -----------------------------------------------------------

    def _scale(self, ctx) -> tuple[list[float], np.ndarray]:
        """Colour classes and percentiles of S. On a map of several states both
        are New York's, whose roads set the scale, and come from region.json."""
        if "s_grid" in self.region:
            return self.region["s_breaks"], np.asarray(self.region["s_grid"], dtype=np.float64)
        return s_breaks(ctx.g, ctx.S), s_grid(ctx.g, ctx.S)

    def load(self) -> None:
        t0 = time.monotonic()
        try:
            ctx = self.loader()
            breaks, grid = self._scale(ctx)
        except Exception as exc:  # reported through /api/health
            self.error = f"{type(exc).__name__}: {exc}"
            self.status = "error"
            return
        self.ctx, self.breaks, self.grid = ctx, breaks, grid
        self.load_s = round(time.monotonic() - t0, 1)
        self.status = "ready"
        self.warm_waypoints()

    def warm_waypoints(self) -> None:
        """Build the waypoint module's spatial index and reverse time matrix now
        instead of on the first request."""
        with self.lock:
            try:
                self.ctx.g.rev_time_matrix()
            except Exception:
                pass
            try:
                from ..waypoints import _index

                _index(self.ctx.g)
            except Exception:  # never fatal: reduce_to_waypoints builds it on demand
                pass

    def start_loading(self) -> threading.Thread:
        th = threading.Thread(target=self.load, name="scenic-context-load", daemon=True)
        th.start()
        return th

    def _ready(self):
        if self.status == "loading":
            raise ApiError(503, "Still loading the road graph and scores. Try again in a moment.")
        if self.status != "ready":
            raise ApiError(503, f"The route data failed to load ({self.error}). If you run this server, "
                                "check the data folders and restart `scenic serve`.")
        return self.ctx

    # ---- handlers ------------------------------------------------------------

    def health(self) -> dict:
        from ..loop import DIRECTIONS

        out = {"status": self.status, "region": self.region["name"], "title": title_area(self.region), "states": states_text(self.region),
               "bbox": list(self.region["bbox"]),
               "max_snap_m": MAX_SNAP_M}
        if self.status == "ready":
            lc = self.loop_cfg
            out.update({
                "edges": int(self.ctx.g.n_edges),
                "moments": int(len(self.ctx.moments.id)),
                "s_breaks": self.breaks,
                "budgets": [_label(b) for b in sorted(self.ctx.cfg["budgets"])],
                "load_s": self.load_s,
                "loop": {
                    "budgets_min": [int(m) for m in lc["budgets_min"]],
                    "default_min": int(lc["default_min"]),
                    "min_minutes": int(lc["min_minutes"]),
                    "max_minutes": int(lc["max_minutes"]),
                    "directions": list(DIRECTIONS),
                    "n_loops": int(lc["n_loops"]),
                },
            })
        if self.error:
            out["error"] = self.error
        return out

    def geocode(self, body: dict) -> dict:
        q = body.get("q") if isinstance(body, dict) else None
        if not isinstance(q, str):
            raise ApiError(400, "Expected {\"q\": \"place name\"}.")
        return {"results": self.geocoder.search(q)}

    @staticmethod
    def _point(body: dict, name: str, region: dict = NEW_YORK) -> tuple[float, float]:
        p = body.get(name)
        if not isinstance(p, (list, tuple)) or len(p) != 2 or isinstance(p[0], bool) or isinstance(p[1], bool):
            raise ApiError(400, f"'{name}' must be [lat, lon].", name)
        try:
            lat, lon = float(p[0]), float(p[1])
        except (TypeError, ValueError):
            raise ApiError(400, f"'{name}' must be [lat, lon].", name)
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ApiError(400, f"'{name}' must be finite numbers.", name)
        s, w, n, e = region["bbox"]
        if not (s <= lat <= n and w <= lon <= e):
            which, pin = _POINT_WORDS.get(name, (name, name))
            raise ApiError(422, f"The {which} point ({lat:.4f}, {lon:.4f}) is outside {region['name']}. "
                                f"Drag {pin} into {region['name'].removesuffix(' State')}.", name)
        return lat, lon

    def _minutes(self, body: dict) -> float:
        raw = body.get("minutes")
        min_m, max_m = int(self.loop_cfg["min_minutes"]), int(self.loop_cfg["max_minutes"])
        if raw is None or isinstance(raw, bool):
            raise ApiError(400, f"'minutes' must be between {min_m} and {max_m}.",
                           code="bad_minutes", min=min_m, max=max_m)
        try:
            m = float(raw)
        except (TypeError, ValueError):
            raise ApiError(400, f"'minutes' must be between {min_m} and {max_m}.",
                           code="bad_minutes", min=min_m, max=max_m)
        if not (math.isfinite(m) and min_m <= m <= max_m):
            raise ApiError(400, f"'minutes' must be between {min_m} and {max_m}.",
                           code="bad_minutes", min=min_m, max=max_m)
        return m

    def route(self, body: dict) -> dict:
        if not isinstance(body, dict):
            raise ApiError(400, "Expected a JSON object.")
        a, b = self._point(body, "from", self.region), self._point(body, "to", self.region)
        ctx = self._ready()
        from ..search import DriveTooLong, search

        search_fn = self._search or search
        with self.lock:
            for name, which, pin, p in (("from", "start", "A", a), ("to", "end", "B", b)):
                _, d = ctx.g.snap(*p)
                if d > MAX_SNAP_M:
                    # no distance in the text: the page formats snap_m and limit_m in its own units
                    raise ApiError(422, f"The {which} point is too far from the nearest road in the graph. "
                                        f"Drag {pin} onto a road.", name, code="snap_far",
                                   snap_m=round(d), limit_m=round(MAX_SNAP_M))
            t0 = time.monotonic()
            try:
                if self.search_budget_s:
                    res = search_fn(ctx, a, b, time_budget_s=self.search_budget_s)
                else:
                    res = search_fn(ctx, a, b)
            except DriveTooLong as exc:
                raise ApiError(422, str(exc), code="too_long", fastest_min=round(exc.fastest_min),
                               limit_min=round(exc.limit_min))
            search_s = time.monotonic() - t0
        if res is None:
            raise ApiError(404, "No route found between these points: they may snap to the same junction "
                                "or be disconnected. Move A or B to a different road.")
        payload, sr_by_key = route_payload(ctx, res, self.breaks, self.grid, self.max_points)
        rid = uuid.uuid4().hex[:12]
        edges_by_key = {k: np.asarray(sr.edges, dtype=np.int32) for k, sr in sr_by_key.items()}
        with self._rlock:
            self.results[rid] = {"s_fast": float(res.s_fast), "edges": edges_by_key, "waypoints": {}}
            while len(self.results) > KEEP_RESULTS:
                self.results.popitem(last=False)
        return {
            "id": rid, "from": [round(a[0], 5), round(a[1], 5)], "to": [round(b[0], 5), round(b[1], 5)],
            "snap_m": [round(res.snap["from_snap_m"]), round(res.snap["to_snap_m"])],
            "t0_min": round(res.t0 / 60, 1), "S_fast": round(res.s_fast, 3), "kept": len(res.kept),
            "search_s": round(search_s, 2), "seconds": res.seconds, "s_breaks": self.breaks, **payload,
            **({"partial": True} if getattr(res, "truncated", False) else {}),
        }

    def loop(self, body: dict) -> dict:
        if not isinstance(body, dict):
            raise ApiError(400, "Expected a JSON object.")
        start = self._point(body, "start", self.region)
        minutes = self._minutes(body)
        from ..loop import DIRECTIONS, LoopError, Steer, loops, steer_json

        raw_steer = body.get("steer", "any")
        if not isinstance(raw_steer, str) or raw_steer not in ("any", "compass", "anchor"):
            raise ApiError(400, "'steer' must be 'any', 'compass', or 'anchor'.")
        if raw_steer == "compass":
            d = body.get("direction")
            if not isinstance(d, str) or d.strip().upper() not in DIRECTIONS:
                raise ApiError(400, "'direction' must be one of N, NE, E, SE, S, SW, W, NW.")
            st_obj = Steer(mode="compass", direction=d.strip().upper())
        elif raw_steer == "anchor":
            has_anc = body.get("anchor") is not None
            raw_feat = body.get("feature")
            if raw_feat is not None and not isinstance(raw_feat, str):
                raise ApiError(400, "'feature' must be a string.")
            has_feat = bool(raw_feat and raw_feat.strip())
            if has_anc == has_feat:
                raise ApiError(400, "Anchor steer requires either 'anchor' or 'feature' (not both).")
            if has_anc:
                anc_pt = self._point(body, "anchor", self.region)
                st_obj = Steer(mode="anchor", point=anc_pt)
            else:
                st_obj = Steer(mode="anchor", feature=raw_feat.strip())
        else:
            st_obj = Steer(mode="any")

        ctx = self._ready()
        loops_fn = self._loops or loops
        with self.lock:
            _, snap_d = ctx.g.snap(*start)
            if snap_d > MAX_SNAP_M:
                raise ApiError(
                    422,
                    "The start point is too far from the nearest road in the graph. Drag the start pin onto a road.",
                    "start",
                    code="snap_far",
                    snap_m=round(snap_d),
                    limit_m=round(MAX_SNAP_M),
                )
            t0 = time.monotonic()
            try:
                res = loops_fn(ctx, start, minutes, steer=st_obj, cfg=self.loop_cfg)
            except LoopError as exc:
                pt = (
                    "anchor"
                    if exc.code in ("unknown_feature", "anchor_far", "anchor_out_of_reach")
                    else ("start" if exc.code == "snap_far" else None)
                )
                raise ApiError(422, exc.message, pt, code=exc.code, **exc.numbers)
            search_s = time.monotonic() - t0

        payload, sr_by_key = loop_payload(ctx, res, self.breaks, self.grid, self.max_points)
        rid = uuid.uuid4().hex[:12]
        edges_by_key = {k: np.asarray(sr.edges, dtype=np.int32) for k, sr in sr_by_key.items()}
        with self._rlock:
            self.results[rid] = {"s_fast": float(res.s_fast), "edges": edges_by_key, "waypoints": {}}
            while len(self.results) > KEEP_RESULTS:
                self.results.popitem(last=False)
        min_val: int | float = int(minutes) if float(minutes).is_integer() else round(float(minutes), 1)
        return {
            "id": rid,
            "mode": "loop",
            "start": [round(start[0], 5), round(start[1], 5)],
            "snap_m": [round(res.snap_m)],
            "minutes": min_val,
            "steer": steer_json(res.steer, res.anchor),
            "s_base": round(res.s_fast, 3),
            "kept": res.kept,
            "built": res.built,
            "search_s": round(search_s, 2),
            "seconds": res.seconds,
            "s_breaks": self.breaks,
            "note": res.note,
            **payload,
        }

    def loop_features(self, body: dict) -> dict:
        if not isinstance(body, dict):
            raise ApiError(400, "Expected a JSON object.")
        start = self._point(body, "start", self.region)
        minutes = self._minutes(body)
        q = body.get("q")
        if q is not None and not isinstance(q, str):
            raise ApiError(400, "'q' must be a string.")
        if isinstance(q, str) and len(q) > MAX_QUERY:
            raise ApiError(400, "'q' is too long.")
        raw_lim = body.get("limit", 8)
        if isinstance(raw_lim, bool) or not isinstance(raw_lim, (int, float)) or not math.isfinite(raw_lim) or raw_lim < 1:
            raise ApiError(400, "'limit' must be a positive integer.")
        limit = min(int(raw_lim), 30)

        ctx = self._ready()
        from ..loop import LoopError, features_in_reach

        with self.lock:
            _, snap_d = ctx.g.snap(*start)
            if snap_d > MAX_SNAP_M:
                raise ApiError(
                    422,
                    "The start point is too far from the nearest road in the graph. Drag the start pin onto a road.",
                    "start",
                    code="snap_far",
                    snap_m=round(snap_d),
                    limit_m=round(MAX_SNAP_M),
                )
            try:
                feats = features_in_reach(ctx, start, minutes, q=q, limit=limit, cfg=self.loop_cfg)
            except LoopError as exc:
                raise ApiError(422, exc.message, "start" if exc.code == "snap_far" else None, code=exc.code, **exc.numbers)
        return {"features": feats}

    def waypoints(self, body: dict) -> dict:
        if not isinstance(body, dict):
            raise ApiError(400, "Expected a JSON object.")
        rid, key = body.get("id"), body.get("key")
        ctx = self._ready()
        with self._rlock:
            stored = self.results.get(rid) if isinstance(rid, str) else None
            if stored is not None and key in stored["waypoints"]:
                return stored["waypoints"][key]
        if stored is None:
            raise ApiError(404, "That search has expired. Search again.")
        raw_edges = stored["edges"].get(key)
        if raw_edges is None:
            raise ApiError(404, f"No route '{key}' in that search. Search again.")
        out = self.waypoints_for(key, raw_edges, stored["s_fast"])
        with self._rlock:
            stored["waypoints"][key] = out
        return out

    def waypoints_for(self, key: str, raw_edges, s_fast: float) -> dict:
        """The /api/waypoints answer for one route given as its edge path
        (what `results` keeps per search); needs no stored search."""
        from ..waypoints import split_waypoints

        ctx = self._ready()
        edges = np.asarray(raw_edges, dtype=np.int64)
        with self.lock:
            t0 = time.monotonic()
            # only roads scenier than the fastest route (or s_base on loops) count toward spacing
            if self._waypoints is not None:
                wr = self._waypoints(ctx.g, edge_path=edges, scenic=ctx.S,
                                     s_fast=s_fast, **WAYPOINT_OPTS)
                full, parts = wr, []
            else:
                wr, full, parts = split_waypoints(
                    ctx.g, edge_path=edges, scenic=ctx.S,
                    s_fast=s_fast, follow_target=WAYPOINT_OPTS["follow_target"],
                )
            secs = time.monotonic() - t0
        if wr.origin == wr.destination and len(wr.waypoints) == 0 and not parts:
            raise ApiError(500, "Could not place waypoints for this loop. Try another loop.")
        try:
            url = wr.url
            part_urls = [p.url for p in parts]
        except AssertionError as exc:  # maps_url refuses links over the length limit
            raise ApiError(500, f"Could not build a Google Maps link ({exc}). Try another route.")
        active = full if parts else wr
        handoffs = {p.handoff_n for p in parts if p.handoff_n is not None}
        out = {
            "key": key, "url": url, "url_length": len(url),
            "origin": [round(active.origin[0], 5), round(active.origin[1], 5)],
            "destination": [round(active.destination[0], 5), round(active.destination[1], 5)],
            "waypoints": [
                {"n": i + 1, "lat": round(w.lat, 5), "lon": round(w.lon, 5), "road": w.road,
                 "tier": int(w.tier), **({"split": True} if (i + 1) in handoffs else {})}
                for i, w in enumerate(active.waypoints)
            ],
            "meets_target": bool(active.meets_target), "follow_target": active.follow_target,
            "summary": active.summary(), "notes": list(active.notes),
            "parts": [
                {
                    "part": p.part, "url": p_url, "url_length": len(p_url),
                    "origin": [round(p.origin[0], 5), round(p.origin[1], 5)],
                    "destination": [round(p.destination[0], 5), round(p.destination[1], 5)],
                    "waypoints": len(p.waypoints), "first_n": p.first_n, "last_n": p.last_n,
                    "handoff_n": p.handoff_n, "handoff_road": p.handoff_road,
                    "eta_min": round(p.eta_s / 60, 1), "km": round(p.length_m / 1000, 2),
                }
                for p, p_url in zip(parts, part_urls)
            ],
            "seconds": round(secs, 2),
        }
        if parts:
            out["single"] = {
                "url": url, "waypoints": len(wr.waypoints),
                "overlap": round(wr.overlap, 4), "meets_target": bool(wr.meets_target),
            }
        return out

    # ---- dispatch ------------------------------------------------------------

    def api(self, method: str, path: str, body=None) -> tuple[int, dict]:
        routes = {("GET", "/api/health"): lambda: self.health(),
                  ("POST", "/api/geocode"): lambda: self.geocode(body),
                  ("POST", "/api/route"): lambda: self.route(body),
                  ("POST", "/api/loop"): lambda: self.loop(body),
                  ("POST", "/api/loop/features"): lambda: self.loop_features(body),
                  ("POST", "/api/waypoints"): lambda: self.waypoints(body)}
        fn = routes.get((method, path))
        if fn is None:
            if any(p == path for _, p in routes):
                return 405, {"error": f"{method} not allowed on {path}"}
            return 404, {"error": f"no endpoint {path}"}
        try:
            return 200, fn()
        except ApiError as exc:
            return exc.status, exc.payload()
        except Exception as exc:  # keep the server up and tell the page
            return 500, {"error": f"{type(exc).__name__}: {exc}"}


# --------------------------------------------------------------------------
# HTTP

_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
          ".ico": "image/x-icon", ".woff2": "font/woff2"}

# Leaflet is self-hosted under static/vendor/, so scripts and styles are 'self' only.
# img-src: the base layers' tile servers (docs/PUBLISH.md): OSM streets, and USGS
# The National Map topo and imagery (both on basemap.nationalmap.gov).
TILE_HOSTS = ("https://tile.openstreetmap.org", "https://basemap.nationalmap.gov")
CSP_BASE = ("default-src 'self'; script-src 'self'; style-src 'self'; "
            f"img-src 'self' data: {' '.join(TILE_HOSTS)}; "
            "connect-src 'self'; base-uri 'none'; form-action 'none'")
CSP = CSP_BASE + "; frame-ancestors 'none'"  # frame-ancestors only works as a header, not in <meta>

MAX_BODY = 64 * 1024


class Handler(BaseHTTPRequestHandler):
    app: App  # set by make_server
    server_version = "maps-for-wanderers/0.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quieter than the default; no client address
        if getattr(self.server, "verbose", False):
            super().log_message(fmt, *args)

    def _host_ok(self) -> bool:
        """Refuse requests whose Host is not this machine's loopback name
        (blocks DNS-rebinding pages from reaching the API)."""
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        return host in ("127.0.0.1", "localhost")

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        gz = len(body) > 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "")
        if gz:
            body = gzip.compress(body, compresslevel=5)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        # OSM's tile policy asks for a Referer; cross-site requests get the origin only
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj: dict) -> None:
        self._send(status, json.dumps(obj, separators=(",", ":")).encode("utf-8"), "application/json")

    def _static(self, path: str) -> None:
        name = "index.html" if path in ("/", "/index.html") else path[len("/static/"):] if path.startswith("/static/") else None
        if name is None:
            return self._json(404, {"error": "not found"})
        f = (STATIC_DIR / name).resolve()
        if STATIC_DIR not in f.parents or not f.is_file():
            return self._json(404, {"error": "not found"})
        self._send(200, f.read_bytes(), _TYPES.get(f.suffix, "application/octet-stream"),
                   {"Content-Security-Policy": CSP} if f.suffix == ".html" else None)

    def do_GET(self):
        if not self._host_ok():
            return self._json(403, {"error": "bad Host header"})
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/api/"):
            status, obj = self.server.app.api("GET", path)
            return self._json(status, obj)
        return self._static(path)

    do_HEAD = do_GET

    def do_POST(self):
        if not self._host_ok():
            return self._json(403, {"error": "bad Host header"})
        path = urllib.parse.urlsplit(self.path).path
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            return self._json(413, {"error": "request body too large"})
        raw = self.rfile.read(n) if n else b""
        if ctype != "application/json":  # also keeps cross-site form posts out
            return self._json(415, {"error": "send application/json"})
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except (UnicodeDecodeError, ValueError):
            return self._json(400, {"error": "body is not valid JSON"})
        status, obj = self.server.app.api("POST", path, body)
        return self._json(status, obj)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, app: App, port: int, verbose: bool = False):
        self.app = app
        self.verbose = verbose
        super().__init__((HOST, port), Handler)

    def server_bind(self) -> None:
        """Bind without HTTPServer's reverse DNS lookup of 127.0.0.1, which
        can hang for half a minute on some networks; the name is unused."""
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def make_server(app: App, port: int = DEFAULT_PORT, verbose: bool = False) -> Server:
    """An HTTP server for `app` on 127.0.0.1:`port` (0 picks a free port).
    There is deliberately no host argument."""
    return Server(app, port, verbose)


def context_loader(graph_dir: Path | None = None, score_dir: Path | None = None,
                   runtime_dir: Path | bool | None = None) -> Callable[[], object]:
    """How `scenic serve` loads its Context: from the parquet files, or with
    `runtime_dir` (True = data/runtime) from memory-mapped runtime files,
    which are built first when missing or stale (`scenic.runtime`)."""
    from ..search import Context

    if not runtime_dir:
        return lambda: Context.load(graph_dir, score_dir)

    def load():
        from .. import runtime

        out = runtime.ensure(graph_dir, score_dir, None if runtime_dir is True else Path(runtime_dir))
        return runtime.load(graph_dir, score_dir, out)

    return load


def serve(port: int = DEFAULT_PORT, graph_dir: Path | None = None, score_dir: Path | None = None,
          verbose: bool = False, open_browser: bool = False, runtime_dir: Path | bool | None = None) -> int:
    import sys
    import webbrowser

    from ..setup_data import format_missing_data_message, missing_serve_files

    gdir, sdir, missing = missing_serve_files(graph_dir, score_dir)
    if missing:
        print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic serve"), file=sys.stderr)
        return 1

    app = App(loader=context_loader(graph_dir, score_dir, runtime_dir), region=load_region(graph_dir))
    httpd = make_server(app, port, verbose)
    app.start_loading()
    host, p = httpd.server_address[:2]
    url = f"http://{host}:{p}/"
    print(f"Maps for Wanderers on {url}  (loading route data in the background; Ctrl-C stops)",
          flush=True)
    if open_browser:
        t = threading.Timer(0.15, webbrowser.open, args=[url])
        t.daemon = True
        t.start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0
