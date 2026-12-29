"""Routing on the statewide graph with scipy.sparse.csgraph.

`RoadGraph.route(..., edge_cost=...)` takes any positive per-edge cost array,
so a scenic cost (PLAN.md 2.3: t * (1 + lambda * (1 - S))) can replace travel
time later without touching this module. Reported minutes and km always come
from the edge's travel time and length, whatever cost drove the search.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix
from scipy.spatial import cKDTree

from . import data_dir
from .graph import EARTH_RADIUS_M, edges_fingerprint, haversine_m, read_edge_delays
from .trees import dijkstra, side_by_side

MIN_COST = 1e-6  # csgraph needs strictly positive weights on stored entries


def road_name(label: str | None) -> str:
    """A road's name for people: OSM joins the numbers of a shared road with
    semicolons ("US 20;NY 5"); this gives "US 20 and NY 5"."""
    parts = list(dict.fromkeys(x.strip() for x in (label or "").split(";") if x.strip()))
    return join_words(parts)


def join_words(words: list[str]) -> str:
    """"a", "a and b", "a, b and c"."""
    return f"{', '.join(words[:-1])} and {words[-1]}" if len(words) > 1 else "".join(words)


def spans(start: np.ndarray, count: np.ndarray) -> np.ndarray:
    """The integers start[k] ... start[k] + count[k] - 1 for every k, in one array."""
    end = np.cumsum(count)
    out = np.arange(end[-1] if len(end) else 0, dtype=np.int32)
    out += np.repeat((start - (end - count)).astype(np.int32), count)
    return out


def load_delay_time(path: Path, edges) -> np.ndarray:
    """time_s from edge_delays.parquet, which must have been built for
    `edges` (the edges.parquet table): same rows in the same order, checked
    by fingerprint."""
    return read_edge_delays(path, edges_fingerprint(edges), columns=["time_s"]).column("time_s").to_numpy()


@dataclass
class Route:
    nodes: np.ndarray  # node indices, source first
    edges: np.ndarray  # edge indices in travel order
    reversed: np.ndarray  # bool: edge driven v -> u
    time_s: float
    length_m: float
    cost: float
    geometry: list[tuple[float, float]] = field(default_factory=list)  # (lon, lat)

    def __getattr__(self, name: str):
        if name != "geometry" or "points" not in vars(self):
            raise AttributeError(name)
        # most routes of a search are never drawn: list the points of `make_route` when first asked for
        self.geometry = list(zip(*(v.tolist() for v in self.points)))
        return self.geometry

    @property
    def minutes(self) -> float:
        return self.time_s / 60

    @property
    def km(self) -> float:
        return self.length_m / 1000

    def geojson(self, properties: dict | None = None) -> dict:
        props = {"minutes": round(self.minutes, 2), "km": round(self.km, 3), "edges": int(len(self.edges))}
        props.update(properties or {})
        return {
            "type": "FeatureCollection",
            "features": [{
                "type": "Feature",
                "properties": props,
                "geometry": {"type": "LineString", "coordinates": [list(p) for p in self.geometry]},
            }],
        }


# words for unnamed roads, by OSM highway class
_CLASS_WORDS = {
    **{f"{c}_link": "ramp" for c in ("motorway", "trunk", "primary", "secondary", "tertiary")},
    "unclassified": "unnamed road", "residential": "local street", "service": "service road",
    "living_street": "local street", "track": "track",
}

class RoadGraph:
    """Directed road graph: every edge gives an arc u -> v, and two-way edges
    also v -> u. Parallel arcs between the same pair keep the cheapest."""

    _twins = None  # see twin_arcs

    def __init__(self, node_lon, node_lat, u, v, oneway, time_s, length_m,
                 lcc=None, geom_off=None, geom_lon=None, geom_lat=None, edges_table=None):
        self.node_lon = np.asarray(node_lon, dtype=np.float64)
        self.node_lat = np.asarray(node_lat, dtype=np.float64)
        self.u = np.asarray(u, dtype=np.int32)
        self.v = np.asarray(v, dtype=np.int32)
        self.oneway = np.asarray(oneway, dtype=bool)
        self.time_s = np.asarray(time_s, dtype=np.float64)
        self.length_m = np.asarray(length_m, dtype=np.float64)
        self.n_nodes = len(self.node_lon)
        self.n_edges = len(self.u)
        self.lcc = np.ones(self.n_nodes, bool) if lcc is None else np.asarray(lcc, dtype=bool)
        self.geom_off = None if geom_off is None else np.asarray(geom_off, dtype=np.int32)
        self.geom_lon = geom_lon
        self.geom_lat = geom_lat
        self.edges_table = edges_table

        two = ~self.oneway
        idx = np.arange(self.n_edges, dtype=np.int32)
        self.arc_tail = np.concatenate([self.u, self.v[two]])
        self.arc_head = np.concatenate([self.v, self.u[two]])
        self.arc_edge = np.concatenate([idx, idx[two]])
        self.arc_rev = np.concatenate([np.zeros(self.n_edges, bool), np.ones(int(two.sum()), bool)])
        loop = self.arc_tail == self.arc_head
        if loop.any():
            keep = ~loop
            for name in ("arc_tail", "arc_head", "arc_edge", "arc_rev"):
                setattr(self, name, getattr(self, name)[keep])

        self._lat0 = float(np.radians(self.node_lat.mean())) if self.n_nodes else 0.0
        snap_nodes = np.flatnonzero(self.lcc).astype(np.int32)
        self._snap_nodes = snap_nodes
        self._kdtree = cKDTree(self._project(self.node_lon[snap_nodes], self.node_lat[snap_nodes]))
        self._cache = None
        self._rev_cache = None

    # ---- loading -----------------------------------------------------------

    @classmethod
    def load(cls, graph_dir: Path | None = None, delays: bool = True) -> "RoadGraph":
        """Load data/graph. Travel time comes from edge_delays.parquet (free
        flow plus signal, stop and junction delays) when that file exists and
        `delays` is true, else from the free-flow time_s in edges.parquet."""
        import pyarrow as pa
        import pyarrow.parquet as pq

        graph_dir = Path(graph_dir or data_dir() / "graph")
        edges_path = graph_dir / "edges.parquet"
        nodes = np.load(graph_dir / "nodes.npz")
        attr_cols = [c for c in pq.read_schema(edges_path).names if c not in ("lon", "lat")]
        t = pq.read_table(edges_path, columns=attr_cols)
        time_s = t.column("time_s").to_numpy()
        delay_path = graph_dir / "edge_delays.parquet"
        if delays and delay_path.exists():
            time_s = load_delay_time(delay_path, t)
        u = t.column("u").to_numpy()
        v = t.column("v").to_numpy()
        oneway = t.column("oneway").to_numpy()
        length_m = t.column("length_m").to_numpy()

        lon_col = pq.read_table(edges_path, columns=["lon"]).column(0).combine_chunks()
        geom_off = np.array(lon_col.offsets.to_numpy(), dtype=np.int32, copy=True)
        geom_lon = np.array(lon_col.values.to_numpy(), dtype=np.float64, copy=True)
        del lon_col
        pa.default_memory_pool().release_unused()

        lat_col = pq.read_table(edges_path, columns=["lat"]).column(0).combine_chunks()
        geom_lat = np.array(lat_col.values.to_numpy(), dtype=np.float64, copy=True)
        del lat_col
        pa.default_memory_pool().release_unused()

        return cls(
            nodes["lon"], nodes["lat"],
            u, v, oneway,
            time_s, length_m,
            lcc=nodes["lcc"],
            geom_off=geom_off, geom_lon=geom_lon, geom_lat=geom_lat,
            edges_table=t,
        )

    def set_time(self, time_s: np.ndarray) -> None:
        """Replace the per-edge travel time (and drop the cached matrix)."""
        time_s = np.asarray(time_s, dtype=np.float64)
        if time_s.shape != (self.n_edges,):
            raise ValueError(f"time_s must have shape ({self.n_edges},)")
        self.time_s = time_s
        self._cache = None
        self._rev_cache = None

    # ---- snapping ----------------------------------------------------------

    def _project(self, lon, lat):
        lon = np.radians(np.asarray(lon, dtype=np.float64))
        lat = np.radians(np.asarray(lat, dtype=np.float64))
        return np.column_stack([EARTH_RADIUS_M * lon * np.cos(self._lat0), EARTH_RADIUS_M * lat])

    def snap(self, lat: float, lon: float) -> tuple[int, float]:
        """Nearest node in the largest strongly connected component, and its
        great-circle distance in metres."""
        _, i = self._kdtree.query(self._project([lon], [lat])[0])
        n = int(self._snap_nodes[i])
        return n, float(haversine_m(lon, lat, self.node_lon[n], self.node_lat[n]))

    # ---- search ------------------------------------------------------------

    def _matrix(self, edge_cost: np.ndarray):
        """CSR matrix over deduplicated arcs, plus the arc chosen per entry."""
        default = edge_cost is self.time_s  # only the travel-time matrix is cached
        if default and self._cache is not None:
            return self._cache
        arc_cost = np.maximum(np.asarray(edge_cost, dtype=np.float64)[self.arc_edge], MIN_COST)
        order = np.lexsort((arc_cost, self.arc_head, self.arc_tail))
        t, h = self.arc_tail[order], self.arc_head[order]
        first = np.ones(len(order), bool)
        first[1:] = (t[1:] != t[:-1]) | (h[1:] != h[:-1])
        sel = order[first].astype(np.int32, copy=False)
        tail, head = self.arc_tail[sel], self.arc_head[sel]
        indptr = np.zeros(self.n_nodes + 1, dtype=np.int32)
        np.cumsum(np.bincount(tail, minlength=self.n_nodes), out=indptr[1:])
        m = csr_matrix((arc_cost[sel], head, indptr), shape=(self.n_nodes, self.n_nodes))
        out = (m, sel, indptr)
        if default:
            self._cache = out
        return out

    def twin_arcs(self) -> np.ndarray:
        """Cached list of the few arcs that have a faster one between the same two nodes."""
        _, fastest, _ = self._matrix(self.time_s)
        if self._twins is None or self._twins[0] is not fastest:
            slower = np.ones(len(self.arc_edge), bool)
            slower[fastest] = False
            self._twins = (fastest, np.flatnonzero(slower))
        return self._twins[1]

    def rev_time_matrix(self) -> csr_matrix:
        """Cached transpose CSR of the travel-time matrix."""
        m, _, _ = self._matrix(self.time_s)
        if self._rev_cache is None or self._rev_cache[0] is not m:
            self._rev_cache = (m, m.T.tocsr())
        return self._rev_cache[1]

    def times(self, a: int, b: int, limit: float) -> list[np.ndarray]:
        """Travel time from node `a` to every node, and from every node to `b`; infinite past `limit`."""
        return side_by_side(dijkstra, (self._matrix(self.time_s)[0], self.rev_time_matrix()), (a, b), (limit, limit))

    def route(self, src: int, dst: int, edge_cost: np.ndarray | None = None) -> Route | None:
        """Cheapest path from node `src` to node `dst` under `edge_cost`
        (default: travel time in seconds). None if unreachable."""
        cost = self.time_s if edge_cost is None else np.asarray(edge_cost)
        if cost.shape != (self.n_edges,):
            raise ValueError(f"edge_cost must have shape ({self.n_edges},)")
        if np.any(cost < 0) or not np.all(np.isfinite(cost)):
            raise ValueError("edge_cost must be finite and non-negative")
        m, sel, indptr = self._matrix(cost)
        dist, pred = dijkstra(m, src, paths=True, ends=[dst])
        if not np.isfinite(dist[dst]):
            return None
        path = [dst]
        while path[-1] != src:
            path.append(int(pred[path[-1]]))
        path = np.asarray(path[::-1], dtype=np.int64)

        heads = m.indices
        arcs = np.empty(len(path) - 1, dtype=np.int64)
        for k in range(len(path) - 1):
            a, b = path[k], path[k + 1]
            lo, hi = indptr[a], indptr[a + 1]
            arcs[k] = sel[lo + np.searchsorted(heads[lo:hi], b)]
        return self.make_route(path, arcs, float(dist[dst]))

    def fastest(self, a_latlon: tuple[float, float], b_latlon: tuple[float, float],
                edge_cost: np.ndarray | None = None) -> tuple[Route | None, dict]:
        src, ds = self.snap(*a_latlon)
        dst, dd = self.snap(*b_latlon)
        return self.route(src, dst, edge_cost), {"from_node": src, "from_snap_m": ds,
                                                 "to_node": dst, "to_snap_m": dd}

    def make_route(self, path, arcs, cost: float = float("nan")) -> Route:
        """A Route from a node path and the arc (index into arc_*) driven
        between each pair of consecutive nodes; used by scenic.search,
        which runs its own Dijkstra on a part of the graph."""
        path = np.asarray(path, dtype=np.int64)
        arcs = np.asarray(arcs, dtype=np.int64)
        if len(arcs) != max(len(path) - 1, 0):
            raise ValueError("need one arc per consecutive node pair")
        edges = self.arc_edge[arcs]
        rev = self.arc_rev[arcs]
        route = Route(nodes=path, edges=edges, reversed=rev,
                      time_s=float(self.time_s[edges].sum()), length_m=float(self.length_m[edges].sum()),
                      cost=float(cost))
        del route.geometry
        route.points = self._points(path, edges, rev)
        return route

    # ---- output ------------------------------------------------------------

    def route_of(self, start: int, arcs: np.ndarray, cost: float = float("nan")) -> Route:
        """The route from node `start` along `arcs`."""
        arcs = np.asarray(arcs, dtype=np.int64)
        return self.make_route(np.append(start, self.arc_head[arcs]), arcs, cost)

    def _geometry(self, path, edges, rev) -> list[tuple[float, float]]:
        return list(zip(*(v.tolist() for v in self._points(path, edges, rev))))

    def _points(self, path, edges, rev) -> tuple[np.ndarray, np.ndarray]:
        """Longitudes and latitudes along the route."""
        if self.geom_off is None:
            return self.node_lon[path], self.node_lat[path]
        rev, first = np.asarray(rev, dtype=bool), self.geom_off[edges]
        count = self.geom_off[np.add(edges, 1)] - first
        start, step = np.where(rev, first + count - 1, first), np.where(rev, -1, 1)
        start[1:] += step[1:]  # edges share the point where they meet
        count[1:] -= 1
        at = np.repeat(start, count) + np.repeat(step, count) * spans(np.zeros(len(count), int), count)
        return self.geom_lon[at], self.geom_lat[at]

    def road_summary(self, route: Route, top: int = 8) -> list[tuple[str, float]]:
        """Roads the route uses most, by km (label = ref, else name, else class)."""
        if self.edges_table is None:
            return []
        sub = self.edges_table.select(["ref", "name", "highway"]).take(route.edges).to_pylist()
        km: dict[str, float] = {}
        for row, e in zip(sub, route.edges):
            label = road_name(row["ref"] or row["name"]) or _CLASS_WORDS.get(row["highway"], row["highway"])
            km[label] = km.get(label, 0.0) + self.length_m[e] / 1000
        return sorted(km.items(), key=lambda kv: -kv[1])[:top]
