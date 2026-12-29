"""A-to-B scenic search (docs/PLAN.md section 2, docs/SCORE_V02.md section 4).

    ctx = Context.load()
    res = search(ctx, (43.15729, -77.61521), (43.04812, -76.14742))
    res.picks[1.30].route.edges   # ordered edge indices into edges.parquet
    res.picks[1.30].route.nodes   # ordered node indices into nodes.npz

Steps:

1. Fastest route (time only) gives t0 and S_fast, its time-weighted mean S.
   One forward Dijkstra from A and one reverse from B on time give
   t(A->n) + t(n->B) for every node; the search runs on the nodes where
   that is at most cap * t0 (no route under the cap can leave them). The
   cap is also at most max_minutes; when t0 alone reaches that, there is no
   search (DriveTooLong).
2. lambda sweep: cost = t * (1 + lambda * (1 - S)); every distinct route
   under the cap is kept.
3. Alternatives: the sweep again for a few lambdas with the edges of every
   route kept so far costing (1 + reuse_penalty) times more.
4. Via moments: the same two time trees give t(A->M) + t(M->B) for every
   moment (driving its best edge). Moments under the cap that the fastest
   route does not pass are ranked by m / extra minutes; the best via_top
   overall and the best via_top_per_band in each budget band seed routes
   A -> M -> B, built with lambda = via_lambda legs and with fastest legs.
   A second and third moment are added greedily (re-ranked by m / extra
   minutes against the current route, best insertion point) while the
   time stays under the cap.
5. Every kept route is scored (`score_route`):
     scenic_min = sum_e t_e * max(0, S_e - S_fast) / 60
     moment_pts = sum of points of distinct moments the route passes (within
                  moment_radius_m, or driving one of the moment's edges),
                  at most one per moment_spacing_km of route and
                  moments_per_hour per hour of t0, best first; town centers
                  count when the route drives along their main street and
                  have their own cap, towns_per_hour
     score      = scenic_min + moment_minutes * moment_pts
   where a moment's points are m ** moment_power and the cap is at least
   moments_min_cap.
6. The best route under each budget is picked, smallest budget first. A
   larger budget whose best route repeats (or shares more than
   pick_max_overlap of its length with) a smaller budget's pick takes the
   best clearly different route scoring at least pick_min_score_frac of
   its best; with none it repeats the earlier pick and is marked shared.

The budget is our own ETA ratio t / t0, both from the same speed model.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

from .graph import haversine_m
from .route import MIN_COST, RoadGraph, Route, road_name, spans

if TYPE_CHECKING:
    from .history import HistoryBias


GENERIC_FEATURES = {"cliff", "waterfall", "viewpoint"}  # OSM kinds used as labels for unnamed features

# --------------------------------------------------------------------------
# Graph pieces


def in_rows(indptr: np.ndarray, rows: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Positions of the entries in these rows of a CSR matrix, and how many each row has."""
    count = indptr[np.add(rows, 1)] - indptr[rows]
    return spans(indptr[rows], count), count


class ArcSet:
    """The arcs between `nodes` (node ids of `g`; all of them by default), with
    one matrix entry per node pair, so that each `CostGraph` over them only
    fills in costs. Row k of the matrices is nodes[k], which keeps the time and
    memory of a search in step with the area it covers, not with the map.
    Trees grow faster when nodes that are close together have close rows."""

    def __init__(self, g: RoadGraph, nodes: np.ndarray | None = None):
        m, fastest, indptr = g._matrix(g.time_s)
        self.nodes = np.arange(g.n_nodes) if nodes is None else nodes
        self.n = n = len(self.nodes)
        self.row = np.full(g.n_nodes, -1, np.int32)  # row of each node id, -1 outside the set
        self.row[self.nodes] = np.arange(n, dtype=np.int32)
        at, count = in_rows(indptr, self.nodes)
        head = self.row[m.indices[at]]
        inside = head >= 0
        self.tail = np.repeat(np.arange(n, dtype=np.int32), count)[inside]
        self.indices = head[inside]
        self.indptr = np.zeros(n + 1, dtype=np.int32)
        np.cumsum(np.bincount(self.tail, minlength=n), out=self.indptr[1:])
        # node pairs with parallel arcs: the cheapest depends on the cost, so list the others too
        twin = g.twin_arcs()
        t, h = self.row[g.arc_tail[twin]], self.row[g.arc_head[twin]]
        both = (t >= 0) & (h >= 0)
        self._twin_at = self.entries(t[both], h[both])
        self.arc = np.concatenate([fastest[at[inside]], twin[both]])
        self.edge = g.arc_edge[self.arc]  # edge of each arc: index per-edge values with it for `graph`
        self._rev: csr_matrix | None = None

    def entries(self, a: np.ndarray, b: np.ndarray, cost: np.ndarray | None = None) -> np.ndarray:
        """Matrix entry of each node pair a[k] -> b[k] (rows), the cheapest
        one under `cost` if there are several, -1 where there is none."""
        at, count = in_rows(self.indptr, a)
        pair = np.repeat(np.arange(len(count)), count)
        hit = np.flatnonzero(self.indices[at] == np.asarray(b)[pair])
        if cost is not None:
            hit = hit[np.argsort(cost[at[hit]], kind="stable")[::-1]]  # the cheapest is written last
        out = np.full(len(count), -1)
        out[pair[hit]] = at[hit]
        return out

    def driven(self, arc: np.ndarray) -> np.ndarray:
        """The arcs of `g` that these stand for, in driving order."""
        return arc

    @property
    def rev(self) -> csr_matrix:
        """Transpose whose data are positions in the forward matrix."""
        if self._rev is None:
            m = csr_matrix((np.arange(len(self.indices), dtype=np.int32), self.indices, self.indptr),
                           shape=(self.n, self.n))
            self._rev = m.T.tocsr()
        return self._rev

    def graph(self, arc_cost: np.ndarray) -> "CostGraph":
        """The matrix for one cost per arc (aligned with `edge`)."""
        G = CostGraph.__new__(CostGraph)
        G._fill(self, arc_cost)
        return G

    def cheapest(self, arc_cost: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """(cost, arc) of the cheapest arc for every matrix entry."""
        k = len(self.indices)
        cost, arc, extra = arc_cost[:k], self.arc[:k], arc_cost[k:]
        less = np.flatnonzero(extra < cost[self._twin_at])
        if len(less):
            less = less[np.argsort(-extra[less], kind="stable")]  # the cheapest is written last
            cost, arc = cost.copy(), arc.copy()
            cost[self._twin_at[less]] = extra[less]
            arc[self._twin_at[less]] = self.arc[k:][less]
        return cost, arc


class Roads(ArcSet):
    """The roads between `nodes`, whose order the rows keep, as a search
    needs them: without dead ends, and with every run of road between two
    junctions as one arc. That halves the nodes. The nodes `fixed` always
    stay. Two runs may join the same junctions, so the matrices can hold
    several entries for a node pair."""

    def __init__(self, g: RoadGraph, nodes: np.ndarray, fixed: np.ndarray):
        row = np.full(g.n_nodes, -1, np.int32)
        row[nodes] = np.arange(len(nodes), dtype=np.int32)
        edge = np.flatnonzero(row[g.u] >= 0)
        edge = edge[row[g.v[edge]] >= 0]
        # edge k is driven forward, from tail[k] to head[k], by arc way[k] and back by way[k + m] (-1: one way)
        m, u, v = len(edge), row[g.u[edge]], row[g.v[edge]]
        way = np.concatenate(edge_arcs(g, edge))
        tail, head = np.append(u, v), np.append(v, u)
        # degree of each node, and the sum of its edges, which names the last one left
        size, ids = len(nodes) + 1, np.arange(m)
        degree = np.bincount(tail, minlength=size)
        edges = np.bincount(u, ids, size)
        edges += np.bincount(v, ids, size)
        edges = edges.astype(np.int32)
        junction = np.zeros(size, bool)  # row -1 stands for all nodes outside
        junction[row[fixed]] = True
        end = np.flatnonzero((degree == 1) & ~junction)
        while len(end):  # take dead ends off, the last edge first
            e = edges[end]
            way[e] = way[e + m] = -1
            degree[end] = 0
            end = u[e] + v[e] - end
            np.subtract.at(degree, end, 1)
            np.subtract.at(edges, end, e)
            end = np.unique(end[(degree[end] == 1) & ~junction[end]])
        junction |= degree > 2
        # follow every road from a junction to the next one, one edge of all of them at a time
        at = np.flatnonzero((way >= 0) & junction[tail]).astype(np.int32)
        run, start, stop, steps = np.arange(len(at), dtype=np.int32), tail[at], np.full(len(at), -1, np.int32), []
        while len(at):
            steps.append((run, way[at]))
            node = head[at]
            there = junction[node]
            stop[run[there]] = node[there]
            run, at, node = run[~there], at[~there], node[~there]
            e = edges[node] - at % m
            at = np.where(u[e] == node, e, e + m)
            on = way[at] >= 0
            run, at = run[on], at[on]
        del u, v, way, tail, head, degree, edges
        # rows are junctions from here on; sort the runs by their first one
        self.nodes, row = nodes[junction[:-1]], np.cumsum(junction, dtype=np.int32) - 1
        self.n = len(self.nodes)
        self.row = np.full(g.n_nodes, -1, np.int32)
        self.row[self.nodes] = np.arange(self.n, dtype=np.int32)
        good = np.flatnonzero((stop >= 0) & (stop != start))
        by_tail = csr_matrix((good, row[start[good]], np.arange(len(good) + 1)), shape=(len(good), self.n)).tocsc()
        self.indptr, good = by_tail.indptr, by_tail.data
        self.indices = row[stop[good]]
        self.arc = np.arange(len(good), dtype=np.int32)
        self._twin_at = self.arc[:0]
        self._rev = None
        # the arcs of run k are part[first[k]] ... part[first[k + 1] - 1]
        new = np.full(len(start), -1, np.int32)
        new[good] = self.arc
        count = np.bincount(np.concatenate([run for run, _ in steps]), minlength=len(start))[good]
        self.first = np.append(0, np.cumsum(count))
        self.part = np.empty(self.first[-1], np.int32)
        for k, (run, arcs) in enumerate(steps):
            run = new[run]
            self.part[self.first[run[run >= 0]] + k] = arcs[run >= 0]

    def total(self, value: np.ndarray) -> np.ndarray:
        """Sum of one value per arc in `part` for every run."""
        return np.add.reduceat(value, self.first[:-1])

    def driven(self, arc: np.ndarray) -> np.ndarray:
        return self.part[in_rows(self.first, arc)[0]]


def charged(m: csr_matrix, pot: np.ndarray) -> csr_matrix:
    """`m` for A*: every arc also pays for how much `pot`, a lower bound of
    the cost still to go, grows along it. Shortest paths stay the same, and
    distances become the detour from the way `pot` points."""
    c = pot[m.indices]
    c -= np.repeat(pot, np.diff(m.indptr))
    c += m.data
    return csr_matrix((np.maximum(c, 0.0, out=c), m.indices, m.indptr), shape=m.shape)


def downhill(m: csr_matrix) -> np.ndarray:
    """The next node on the way `pot` of `charged` points, from every node:
    along an arc that costs nothing on top."""
    at = np.flatnonzero(m.data < MIN_COST / 2)
    onward = np.full(m.shape[0], -1, np.int32)
    onward[np.searchsorted(m.indptr, at, side="right") - 1] = m.indices[at]
    return onward


def carry_on(dist: np.ndarray, m: csr_matrix, back: csr_matrix, nodes: np.ndarray, limit: float) -> np.ndarray:
    """The distances of `nodes` from the root of the tree `dist`, which stops
    short of some of them: goes on from there up to `limit`, inside `nodes`.
    The same to the last bit as one longer tree. `back` is the transpose of `m`."""
    out = dist[nodes]
    beyond = np.flatnonzero(np.isinf(out))
    n, ids = len(beyond), nodes[beyond]
    row = np.full(len(dist), -1, np.int32)
    row[ids] = np.arange(n, dtype=np.int32)
    at, count = in_rows(m.indptr, ids)
    inside = row[m.indices[at]] >= 0
    at, count = at[inside], np.bincount(np.repeat(np.arange(n, dtype=np.int32), count)[inside], minlength=n)
    into, k = in_rows(back.indptr, ids)
    entry = np.flatnonzero(row[back.indices[into]] < 0)
    into, head = into[entry], np.repeat(np.arange(n, dtype=np.int32), k)[entry]
    start = dist[back.indices[into]] + back.data[into]
    start[np.isinf(start)] = 1e12  # not reached from there
    # row n leads to where the tree stops
    rest = csr_matrix((np.append(m.data[at], start), np.append(row[m.indices[at]], head),
                       np.cumsum(np.concatenate([[0], count, [len(head)]]))), shape=(n + 1, n + 1))
    out[beyond] = dijkstra(rest, directed=True, indices=n, limit=limit)[:-1]
    return out


def walk(onward: np.ndarray, start: int, end: int) -> np.ndarray:
    """The nodes from `start` to `end`, each the `onward` of the one before."""
    p = [int(start)]
    while p[-1] != end:
        p.append(int(onward[p[-1]]))
    return np.asarray(p, dtype=np.int64)


class CostGraph:
    """The arcs of `g` listed in `arcs`, deduplicated to the cheapest arc per
    node pair under `edge_cost`, as forward and reverse CSR matrices.
    Dijkstra trees are cached per (root, direction)."""

    MAX_TREES = 4

    def __init__(self, g: RoadGraph, arcs: np.ndarray, edge_cost: np.ndarray):
        aset = ArcSet(g)
        self._fill(aset, np.where(np.isin(aset.arc, arcs), np.asarray(edge_cost)[aset.edge], np.inf))

    def _fill(self, aset: ArcSet, arc_cost: np.ndarray) -> None:
        self.aset = aset
        self.n = aset.n
        cost, self.arc = aset.cheapest(np.maximum(np.asarray(arc_cost, dtype=np.float64), MIN_COST))
        self.fwd = csr_matrix((cost, aset.indices, aset.indptr), shape=(self.n, self.n))
        self._rev: csr_matrix | None = None
        self._trees: dict = {}  # (root, reverse) -> (potential, limit, distance, next node towards the root)
        self._goal: tuple | None = None  # (node, distance to it, next node) for every node
        self._far: tuple | None = None  # (node, distance from it, node before)
        self._aim: tuple | None = None  # the matrices of `aim`, forward and reverse

    @property
    def rev(self) -> csr_matrix:
        if self._rev is None:
            r = self.aset.rev
            self._rev = csr_matrix((self.fwd.data[r.data], r.indices, r.indptr), shape=(self.n, self.n))
        return self._rev

    def _grow(self, root: int, reverse: bool, limit: float, radius: float = np.inf) -> tuple:
        """(potential, distance, next node towards the root) of a tree that
        holds every node within `limit` and `radius`, as in `dist`. With a
        potential the distance is the detour from the way that points."""
        k, m, pot = (int(root), bool(reverse)), self.rev if reverse else self.fwd, None
        hit = self._trees.pop(k, None)
        if self._aim is None:
            radius = min(radius, limit)
        else:
            limit = max(min(limit, self._cap - self._far[1][root] - self._goal[1][root]), 0.0)
            if limit < 0.4 * radius:  # the ellipse around the way ahead is smaller than the circle around the root
                m, pot = self._aim[reverse], (self._far if reverse else self._goal)[1]
        if hit is None or hit[1] < (radius if hit[0] is None else limit):
            look = radius if pot is None else limit
            hit = (pot, look, *dijkstra(m, directed=True, indices=k[0], return_predecessors=True, limit=look))
        while len(self._trees) >= self.MAX_TREES:
            self._trees.pop(next(iter(self._trees)))
        self._trees[k] = hit
        return hit[0], *hit[2:]

    def _known(self, root: int, reverse: bool, end: int) -> tuple | None:
        """A tree at hand from `root` (to it with `reverse`) that holds `end`, as in `_grow`."""
        whole = self._goal if reverse else self._far
        if whole is not None and root == whole[0]:
            return None, *whole[1:]
        hit = self._trees.get((int(root), bool(reverse)))
        return (hit[0], *hit[2:]) if hit is not None and np.isfinite(hit[2][end]) else None

    def dist(self, root: int, at=slice(None), reverse: bool = False, limit: float = np.inf,
             radius: float = np.inf) -> np.ndarray:
        """Distances from `root` (to it with `reverse`) for the nodes `at`.
        Nodes further than `limit` or `radius` may be missing (infinite
        distance). After `aim`, `limit` is the detour, not the distance."""
        whole = self._goal if reverse else self._far
        if whole is not None and root == whole[0]:
            return whole[1][at]
        pot, d, _ = self._grow(root, reverse, limit, radius)
        return d[at] if pot is None else d[at] + (pot[root] - pot[at])

    def tree(self, root: int, reverse: bool = False, limit: float = np.inf) -> tuple[np.ndarray, np.ndarray | None]:
        """(dist, pred) from `root` (reverse: distances to `root`, pred is
        None), with `limit` as in `dist`."""
        d = self.dist(root, reverse=reverse, limit=limit)
        return d, None if reverse else (self._known(root, False, root) or self._grow(root, False, limit))[2]

    def lead_to(self, dst: int, limit: float = np.inf) -> None:
        """Grow the one tree that leads to `dst` from everywhere within
        `limit`; `path` then reads every path to `dst` off it."""
        self._goal = (int(dst), *dijkstra(self.rev, directed=True, indices=int(dst), return_predecessors=True,
                                          limit=limit))
        self._rev = None  # rarely needed again

    def aim(self, src: int, dst: int, cap: float = np.inf, far=None, to=None) -> None:
        """From here on, trees cover only what a path src -> dst through their
        root can use within a cost of `cap`. This is A*: with every arc
        charged for how much further from `dst` it leads (from `src` in a
        reverse tree) on top of its cost, shortest paths stay the same, and
        the distance found is the detour on the way to `dst`. `far` and `to`
        are the distances of all nodes from `src` and to `dst`, if known."""
        if to is None:
            if self._goal is None:
                self.lead_to(dst)
            far, to = self.dist(src), self._goal[1]
        self._aim, self._cap = (charged(self.fwd, to), charged(self.rev, far)), float(cap)
        self._goal = int(dst), to, downhill(self._aim[0])
        self._far = int(src), far, downhill(self._aim[1])
        self._trees.clear()

    def _join(self, src: int, dst: int, limit: float) -> tuple[bool, tuple] | None:
        """(reverse, tree) for a tree holding both ends: one at hand, or a new
        one, after `aim` on the side with the smaller detour. That grows step
        by step, as most paths need far less than `limit`, the most they can cost."""
        for reverse, root, end in ((False, src, dst), (True, dst, src)):
            hit = self._known(root, reverse, end)
            if hit is not None:
                return (reverse, hit) if np.isfinite(hit[1][end]) else None
        reverse, looks = False, (limit,)
        if self._aim is not None:
            far, to = self._far[1], self._goal[1]
            ahead, back = limit + to[dst] - to[src], limit + far[src] - far[dst]
            reverse, looks = bool(back < ahead), (300.0, 1200.0, 4800.0, min(ahead, back))
        for look in looks:
            hit = self._grow(dst if reverse else src, reverse, min(look, looks[-1]))
            if np.isfinite(hit[1][src if reverse else dst]):
                return reverse, hit
            if look >= looks[-1]:
                break
        return None

    def cost(self, src: int, dst: int) -> float:
        """Cost of the cheapest path, infinite when `aim` rules it out."""
        hit = self._join(src, dst, np.inf)
        if hit is None:
            return np.inf
        root, end = (dst, src) if hit[0] else (src, dst)
        pot, d, _ = hit[1]
        return float(d[end] if pot is None else d[end] + (pot[root] - pot[end]))

    def arcs_between(self, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        """The arcs of `g` driven from each node a[k] to b[k]."""
        at = self.aset.entries(a, b, self.fwd.data)
        if np.any(at < 0):
            raise ValueError("no arc between consecutive path nodes")
        return self.aset.driven(self.arc[at])

    def arcs_on(self, src: int, dst: int, limit: float = np.inf) -> np.ndarray | None:
        """The arcs of `path`."""
        p = self.path(src, dst, limit)
        return None if p is None else self.arcs_between(p[:-1], p[1:])

    def path(self, src: int, dst: int, limit: float = np.inf) -> np.ndarray | None:
        """Node path src -> dst; None when there is none within `limit`."""
        hit = self._join(src, dst, limit)
        if hit is None:
            return None
        reverse, (_, _, onward) = hit
        return walk(onward, src, dst) if reverse else walk(onward, dst, src)[::-1]


def edge_arcs(g: RoadGraph, edges: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """For each of `edges`, its forward arc (u -> v) and reverse arc (v -> u,
    -1 on oneway edges and self loops)."""
    split = int(np.searchsorted(g.arc_rev, True))  # arcs are listed by edge, first all the forward ones
    edges, out = np.asarray(edges, dtype=g.arc_edge.dtype), []
    for part, first in ((g.arc_edge[:split], 0), (g.arc_edge[split:], split)):
        at = np.minimum(np.searchsorted(part, edges), max(len(part) - 1, 0)).astype(np.int32)
        out.append(np.where(part[at] == edges, at + np.int32(first), np.int32(-1)) if len(part) else at * 0 - 1)
    return out[0], out[1]


# --------------------------------------------------------------------------
# Context (loaded once per process)


@dataclass(eq=False)  # compared by identity: a key of the caches below
class Moments:
    id: np.ndarray
    m: np.ndarray
    x: np.ndarray  # EPSG:5070
    y: np.ndarray
    lon: np.ndarray
    lat: np.ndarray
    edge: np.ndarray  # best edge
    type: np.ndarray
    label: np.ndarray
    of_edge: np.ndarray  # moment id per edge, -1 if none
    feature: np.ndarray | None = None  # named lake, bay, river, falls ...; None if unnamed or generic
    group: np.ndarray | None = None  # the water body a bay belongs to (parent_feature), else feature
    town_of_edge: np.ndarray | None = None  # id of the town whose main street the edge is on, -1 if none
    road: np.ndarray | None = None  # the road named in the label, as in edges.parquet

    @classmethod
    def from_table(cls, t, n_edges: int) -> "Moments":
        of_edge, town_of_edge = np.full(n_edges, -1, np.int32), np.full(n_edges, -1, np.int32)
        ids = t.column("id").to_numpy().astype(np.int64)
        for i, typ, mem in zip(ids, t.column("type").to_pylist(), t.column("members").to_pylist()):
            (town_of_edge if typ == "town" else of_edge)[np.asarray(mem, dtype=np.int64)] = int(i)
        order = np.argsort(ids)
        if not np.array_equal(ids[order], np.arange(len(ids))):
            raise ValueError("moment ids must be 0..n-1")
        col = lambda c: np.asarray(t.column(c).to_pylist(), dtype=object)[order]  # noqa: E731
        num = lambda c: np.array(t.column(c).to_numpy()[order], copy=True)  # noqa: E731
        named = lambda a: np.asarray([f if f and f not in GENERIC_FEATURES else None for f in a],  # noqa: E731
                                     dtype=object)
        feat = named(col("feature"))
        group = named(col("parent_feature")) if "parent_feature" in t.column_names else feat
        road = col("road") if "road" in t.column_names else np.full(len(ids), None, dtype=object)
        label = np.asarray([lab.replace(r, road_name(r)) if r and ";" in r else lab
                            for lab, r in zip(col("label"), road)], dtype=object)
        return cls(id=ids[order], m=num("m").astype(np.float64), x=num("x"), y=num("y"), lon=num("lon"),
                   lat=num("lat"), edge=num("edge_idx").astype(np.int64), type=col("type"), label=label,
                   of_edge=of_edge, feature=feat, group=group, town_of_edge=town_of_edge, road=road)

    @property
    def body(self) -> np.ndarray | None:
        """The named feature for spacing and grouping: the parent water body
        of a bay (Lake George for Huddle Bay), else the feature."""
        return self.group if self.group is not None else self.feature

    @property
    def is_town(self) -> np.ndarray:
        return np.asarray(self.type == "town", dtype=bool)

    @classmethod
    def empty(cls, n_edges: int) -> "Moments":
        z = np.zeros(0)
        return cls(np.zeros(0, np.int64), z, z, z, z, z, np.zeros(0, np.int64), np.zeros(0, object),
                   np.zeros(0, object), np.full(n_edges, -1, np.int32), np.zeros(0, object), np.zeros(0, object))


@lru_cache(maxsize=2)
def _street_lengths(mom: Moments, g: RoadGraph) -> dict[int, float]:
    """Length of the main street of every town."""
    at = np.flatnonzero(mom.town_of_edge >= 0)
    at = at[np.argsort(mom.town_of_edge[at], kind="stable")]
    ids, first = np.unique(mom.town_of_edge[at], return_index=True)
    return {int(i): g.length_m[e].sum() for i, e in zip(ids, np.split(at, first[1:]))}


@lru_cache(maxsize=2)
def _moment_cells(mom: Moments, radius: float) -> tuple[np.ndarray, float, float, float]:
    """A coarse grid (cells, west edge, south edge, cell size), false where no
    moment but a town center can be within `radius`: 2 MB for a dozen states."""
    size, x, y = 10 * radius, mom.x[~mom.is_town], mom.y[~mom.is_town]
    if not len(x):
        return np.zeros((1, 1), bool), 0.0, 0.0, size
    west, south = x.min() - 2 * radius, y.min() - 2 * radius
    sides = np.array([-1.001, 1.001]) * radius
    i, j = (((v[:, None] + sides - v0) / size).astype(int) for v, v0 in ((x, west), (y, south)))
    cells = np.zeros((i.max() + 2, j.max() + 2), bool)  # the last row and column stay false: outside
    cells[i[:, [0, 0, 1, 1]], j[:, [0, 1, 0, 1]]] = True
    return cells, west, south, size


def _near_moments(px: np.ndarray, py: np.ndarray, mom: Moments, radius: float) -> np.ndarray:
    """Which points may be within `radius` of a moment, town centers aside."""
    cells, west, south, size = _moment_cells(mom, radius)
    i, j = (np.clip(np.floor((v - v0) / size), -1, k - 1).astype(int)
            for v, v0, k in ((px, west, cells.shape[0]), (py, south, cells.shape[1])))
    return np.flatnonzero(cells[i, j])


REASONS = ("water", "hills", "views", "countryside")  # the four signals of the raw score: W, H, V, L


@dataclass
class Context:
    g: RoadGraph
    S: np.ndarray
    moments: Moments
    cfg: dict  # the [route] section of config/score.toml
    parts: np.ndarray | None = None  # per edge, each signal's share of the raw score (REASONS order)

    @classmethod
    def load(cls, graph_dir: Path | None = None, score_dir: Path | None = None, cfg: dict | None = None,
             g: RoadGraph | None = None) -> "Context":
        import pyarrow as pa
        import pyarrow.parquet as pq

        from . import data_dir
        from .graph import edges_fingerprint, read_edges_fingerprint
        from .moments import load_moments
        from .score import load, load_config

        graph_dir = Path(graph_dir or data_dir() / "graph")
        score_dir = Path(score_dir or data_dir() / "score")
        g = g or RoadGraph.load(graph_dir)
        names = set(pq.read_schema(score_dir / "scores.parquet").names)
        has_parts = {"W", "H", "V", "L"} <= names
        t = load(graph_dir / "edges.parquet", score_dir / "scores.parquet",
                 columns=["S", *("WHVL" if has_parts else "")], edges_table=g.edges_table)
        S = np.array(t.column("S").to_numpy(), dtype=np.float64, copy=True)
        parts = None
        if has_parts:  # raw = 0.40 W + 0.30 H + 0.15 V + 0.15 L (scenic.score.combine)
            w = load_config()["combine"]
            parts = np.column_stack([np.float32(w[k]) * t.column(c).to_numpy() for c, k in
                                     (("W", "w_water"), ("H", "w_hills"), ("V", "w_views"), ("L", "w_land"))])
        del t
        mp = score_dir / "moments.parquet"
        if mp.exists():
            fp = edges_fingerprint(g.edges_table) if g.edges_table is not None else read_edges_fingerprint(graph_dir)
            mt = load_moments(mp, fp)
            mom = Moments.from_table(mt, g.n_edges)
            del mt
        else:
            mom = Moments.empty(g.n_edges)
        pa.default_memory_pool().release_unused()
        cfg = cfg if cfg is not None else load_config()["route"]
        return cls(g=g, S=S, moments=mom, cfg=cfg, parts=parts)


# --------------------------------------------------------------------------
# Routes and their scores


@dataclass
class ScenicRoute:
    route: Route
    origin: str  # "fastest", "lambda 2", "alt lambda 3 #1", "via 12+40 (lambda 1)"
    vias: tuple = ()
    ratio: float = float("nan")
    scenic_min: float = 0.0
    mean_S: float = 0.0  # time-weighted
    moments: list = field(default_factory=list)  # credited moment ids, in route order
    passed: list = field(default_factory=list)  # every moment passed, in route order
    moment_pts: float = 0.0
    score: float = 0.0
    history: dict | None = None

    @property
    def edges(self) -> np.ndarray:
        return self.route.edges

    @property
    def nodes(self) -> np.ndarray:
        return self.route.nodes

    @property
    def minutes(self) -> float:
        return self.route.minutes

    @property
    def km(self) -> float:
        return self.route.km


_TR = {}


def _to5070(lon, lat):
    from pyproj import Transformer

    if "t" not in _TR:
        _TR["t"] = Transformer.from_crs("EPSG:4326", "EPSG:5070", always_xy=True)
    x, y = _TR["t"].transform(np.asarray(lon, dtype=np.float64), np.asarray(lat, dtype=np.float64))
    return np.asarray(x), np.asarray(y)


def _projected(route: Route) -> tuple[np.ndarray, np.ndarray]:
    """The points of the route in EPSG:5070 (kept with it: several checks need them)."""
    if "_xy" not in vars(route):
        points = vars(route).get("points")
        route._xy = _to5070(*(np.asarray(route.geometry).reshape(-1, 2).T if points is None else points))
    return route._xy


def _densify(x, y, step: float, free: np.ndarray | None = None):
    """Points every <= step along the polyline, with distance along it
    (segments marked in `free` add none)."""
    seg = np.hypot(np.diff(x), np.diff(y))
    k = np.maximum(1, np.ceil(seg / step).astype(np.int64))
    i = np.repeat(np.arange(len(seg)), k)
    f = spans(np.zeros(len(k), int), k) / k[i]
    px = np.concatenate([x[i] + f * (x[i + 1] - x[i]), x[-1:]])
    py = np.concatenate([y[i] + f * (y[i + 1] - y[i]), y[-1:]])
    if free is not None:
        seg = np.where(free, 0.0, seg)
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    s = np.concatenate([cum[i] + f * seg[i], cum[-1:]])
    return px, py, s


def ramp_segments(g: RoadGraph, route: Route) -> np.ndarray | None:
    """Which segments of the route's geometry are interchange ramps."""
    if g.edges_table is None or "highway" not in g.edges_table.column_names:
        return None
    import pyarrow.compute as pc

    kind = g.edges_table.column("highway").take(route.edges).cast("string").fill_null("")
    ramp = pc.ends_with(kind, "_link").to_numpy()
    if g.geom_off is None:
        return ramp
    return np.repeat(ramp, g.geom_off[route.edges + 1] - g.geom_off[route.edges] - 1)


def has_spur(route: Route, radius_m: float = 150.0, min_distance_m: float = 1500.0,
             ramps: np.ndarray | None = None) -> bool:
    """Repeated topology or a long return to within radius_m of the path.

    Segments marked in `ramps` (see ramp_segments) do not count towards
    min_distance_m: one large interchange can curl back on itself for 2 km.

    Index short segment midpoints, then measure actual segment distances.
    Sampling only points would miss parallel carriageways near the radius.
    Distances along the path use the same projected geometry as proximity.
    """
    from scipy.spatial import cKDTree
    import shapely

    if len(np.unique(route.nodes)) < len(route.nodes) or len(np.unique(route.edges)) < len(route.edges):
        return True
    x, y = _projected(route)
    if len(x) < 2:
        return False
    px, py, along = _densify(x, y, radius_m / 2, ramps)
    if along[-1] <= min_distance_m:
        return False
    points = np.column_stack([px, py])
    segments = np.stack([points[:-1], points[1:]], axis=1)
    # Each segment is <= radius/2 long. Midpoints within 1.5 * radius
    # include every pair of segments whose actual separation is <= radius.
    # Stretches of 8 segments (all within 2 * radius of the middle of their
    # ends) show first which segments can have such a partner far along.
    first = np.arange(0, len(segments), 8)
    last = np.minimum(first + 8, len(segments))
    i, j = cKDTree((points[first] + points[last]) / 2).query_pairs(radius_m * 5.5, output_type="ndarray").T
    some = np.zeros(len(first), bool)
    far = along[last[j]] - along[first[i]] > min_distance_m
    some[i[far]] = some[j[far]] = True
    some = np.flatnonzero(np.repeat(some, last - first))
    if not len(some):
        return False
    i, j = some[cKDTree(segments[some].mean(axis=1)).query_pairs(radius_m * 1.5, output_type="ndarray")].T
    possible = along[j + 1] - along[i] > min_distance_m
    i, j = i[possible], j[possible]
    if not len(i):
        return False
    one, two = shapely.linestrings(segments[i]), shapely.linestrings(segments[j])
    near = shapely.distance(one, two) <= radius_m
    i, j, one, two = i[near], j[near], one[near], two[near]
    if not len(i):
        return False
    # Minimize spatial distance over the segment pair subject to the
    # required separation along the route. Interior optima are the usual
    # closest points; on the constraint boundary both positions move the
    # same distance along their respective segments.
    closest = shapely.get_coordinates(shapely.shortest_line(one, two)).reshape(-1, 2, 2)
    li, lj = along[i + 1] - along[i], along[j + 1] - along[j]
    si = along[i] + (li > 0) * np.linalg.norm(closest[:, 0] - points[i], axis=1)
    sj = along[j] + (lj > 0) * np.linalg.norm(closest[:, 1] - points[j], axis=1)
    if np.any(sj - si > min_distance_m):
        return True
    gap = min_distance_m - (along[j] - along[i])
    one = (li > 0) != (lj > 0)
    if one.any():
        # Next to a ramp only the other segment adds distance: compare the ramp
        # with the part of that segment that lies beyond the required separation.
        a, b, la, lb, over = i[one], j[one], li[one], lj[one], gap[one]
        end = np.where(la > 0, np.clip(-over, 0, la) / np.maximum(la, 1e-30), 1.0)[:, None]
        begin = np.where(lb > 0, np.clip(over, 0, lb) / np.maximum(lb, 1e-30), 0.0)[:, None]
        part_a = np.stack([points[a], points[a] + end * (points[a + 1] - points[a])], axis=1)
        part_b = np.stack([points[b] + begin * (points[b + 1] - points[b]), points[b + 1]], axis=1)
        if np.any(shapely.distance(shapely.linestrings(part_a), shapely.linestrings(part_b)) < radius_m):
            return True
    lo, hi = np.maximum(0, -gap), np.minimum(li, lj - gap)
    valid = (hi > lo) & (li > 0) & (lj > 0)
    if not valid.any():
        return False
    i, j, li, lj, gap, lo, hi = [v[valid] for v in (i, j, li, lj, gap, lo, hi)]
    di = (points[i + 1] - points[i]) / li[:, None]
    dj = (points[j + 1] - points[j]) / lj[:, None]
    delta = points[j] + gap[:, None] * dj - points[i]
    direction = dj - di
    denom = np.sum(direction * direction, axis=1)
    u = np.clip(-np.sum(delta * direction, axis=1) / np.maximum(denom, 1e-30), lo, hi)
    # Strict spatial inequality leaves room to move beyond the along-path
    # boundary, which itself is not an out-and-back.
    return bool(np.any(np.linalg.norm(delta + u[:, None] * direction, axis=1) < radius_m))


def passed_moments(route: Route, g: RoadGraph, mom: Moments, cfg: dict) -> tuple[np.ndarray, np.ndarray]:
    """Moments the route passes (ids) and their position along it (m): the
    route drives one of the moment's edges or comes within `moment_radius_m`
    of its point. A town center asks for more: the route drives at least
    `town_drive_frac` of its main street, so crossing it or passing near it
    does not count."""
    from scipy.spatial import cKDTree

    memo = vars(route).get("_passed")  # asked for again when the route is scored
    if memo is not None and memo[0] is mom and memo[1] is cfg:
        return memo[2]
    radius = cfg["moment_radius_m"]
    pos: dict[int, float] = {}
    e = route.edges
    if len(e) == 0 or len(mom.id) == 0:
        return np.zeros(0, np.int64), np.zeros(0)
    start = np.concatenate([[0.0], np.cumsum(g.length_m[e])[:-1]])
    hit = mom.of_edge[e]
    for k in np.flatnonzero(hit >= 0):
        mid = int(hit[k])
        pos[mid] = min(pos.get(mid, np.inf), start[k] + 0.5 * g.length_m[e[k]])
    if mom.town_of_edge is not None:
        on = mom.town_of_edge[e]
        for mid in np.unique(on[on >= 0]):
            driven = g.length_m[np.unique(e[on == mid])].sum()
            if driven >= cfg.get("town_drive_frac", 0.4) * _street_lengths(mom, g)[int(mid)]:
                k = int(np.flatnonzero(on == mid)[0])
                pos[int(mid)] = start[k] + 0.5 * g.length_m[e[k]]
    x, y = _projected(route)
    if len(x) >= 2:
        px, py, s = _densify(x, y, radius / 4)
        near = _near_moments(px, py, mom, radius)
        px, py, s = px[near], py[near], s[near]
        sel = np.flatnonzero(~mom.is_town & (mom.x >= px.min() - radius) & (mom.x <= px.max() + radius)
                             & (mom.y >= py.min() - radius) & (mom.y <= py.max() + radius)) if len(near) else near
        if len(sel):
            d, i = cKDTree(np.column_stack([px, py])).query(np.column_stack([mom.x[sel], mom.y[sel]]),
                                                            distance_upper_bound=radius)
            for j in np.flatnonzero(np.isfinite(d)):
                mid = int(mom.id[sel[j]])
                pos[mid] = min(pos.get(mid, np.inf), s[i[j]])
    ids = np.asarray(sorted(pos, key=lambda k: pos[k]), dtype=np.int64)
    route._passed = mom, cfg, (ids, np.asarray([pos[k] for k in ids]))
    return route._passed[2]


def edge_point_ends(g: RoadGraph, edges: np.ndarray) -> np.ndarray:
    """Index in a route's geometry of the last point of each edge driven
    (`RoadGraph._geometry` joins edges at their shared node)."""
    edges = np.asarray(edges, dtype=np.int64)
    if g.geom_off is None:
        return np.arange(1, len(edges) + 1)
    off = np.asarray(g.geom_off)
    return np.cumsum(off[edges + 1] - off[edges] - 1)


@dataclass
class Stop:
    """Where a route meets a moment."""

    lat: float
    lon: float
    minutes: float  # drive time from the start
    edge: int | None  # the edge driven there (None when the geometry does not follow the edges)
    moved: bool  # the route misses the moment's own point


def moment_stops(route: Route, g: RoadGraph, mom: Moments, ids, radius_m: float = 100.0) -> dict[int, Stop]:
    """The point of the route that stands for each moment in `ids`.

    A moment is a cluster of road edges up to 2 km long, on one or more
    roads, and its own point is the middle of the best edge. A route earns
    it by driving any member edge, so that point can be over a km away on a
    road the route never takes. The stop is therefore the nearest point of
    the route when it passes within `radius_m`, and otherwise the nearest
    point on the member edges it drives. When two passes are equally near
    (out and back), it is the first."""
    from scipy.spatial import cKDTree

    e = np.asarray(route.edges, dtype=np.int64)
    geo = np.asarray(route.geometry, dtype=np.float64).reshape(-1, 2)
    ids = [int(i) for i in ids]
    if not ids or len(e) == 0 or len(geo) < 2:
        return {}
    x, y = _to5070(geo[:, 0], geo[:, 1])
    cum = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(x), np.diff(y)))])  # distance at each point
    cum_s = np.concatenate([[0.0], np.cumsum(g.time_s[e])])
    px, py, along = _densify(x, y, 10.0)
    ends = edge_point_ends(g, e)
    if ends[-1] == len(geo) - 1:
        knots = cum[np.concatenate([[0], ends])]  # distance at each edge boundary
        at = np.clip(np.searchsorted(knots, along, side="right") - 1, 0, len(e) - 1)  # edge driven at each sample
    else:  # geometry does not follow the edge layout: spread time by distance
        knots = cum_s / cum_s[-1] * cum[-1] if cum_s[-1] > 0 else np.linspace(0, cum[-1], len(cum_s))
        at = None
    pts = np.column_stack([px, py])
    tree = cKDTree(pts)
    out: dict[int, Stop] = {}
    for i in ids:
        p = np.array([mom.x[i], mom.y[i]], dtype=np.float64)
        d, _ = tree.query(p)
        near = np.asarray(tree.query_ball_point(p, d + 10.0))
        moved = d > radius_m
        if moved and at is not None:
            member = mom.town_of_edge if mom.is_town[i] and mom.town_of_edge is not None else mom.of_edge
            on = np.flatnonzero(member[e[at]] == i)
            if len(on):
                dd = np.hypot(px[on] - p[0], py[on] - p[1])
                near = on[dd <= dd.min() + 10.0]
        k = int(near.min())
        s = along[k]
        out[i] = Stop(lat=float(np.interp(s, cum, geo[:, 1])), lon=float(np.interp(s, cum, geo[:, 0])),
                      minutes=float(np.interp(s, knots, cum_s)) / 60, edge=int(e[at[k]]) if at is not None else None,
                      moved=bool(moved))
    return out


def stop_label(g: RoadGraph, mom: Moments, i: int, stop: Stop | None) -> str:
    """The moment's label, naming the road the route is on when the stop had
    to move to another road ("Skaneateles Lake on US 20 near Mandana")."""
    label = str(mom.label[i])
    old = road_name(mom.road[i]) if mom.road is not None else ""
    if stop is None or not stop.moved or stop.edge is None or not old or g.edges_table is None:
        return label
    row = g.edges_table.select(["ref", "name"]).slice(stop.edge, 1).to_pylist()[0]
    new = road_name(row["ref"] or row["name"])
    if not new or new == old or old in (road_name(row["ref"]), road_name(row["name"])):
        return label
    if f" on {old}" in label:
        return label.replace(f" on {old}", f" on {new}", 1)
    return new + label[len(old):] if label.startswith(old) else label


def credit_moments(ids: np.ndarray, pos: np.ndarray, m: np.ndarray, spacing_m: float, cap: int,
                   feature=None, feature_spacing_m: float = 0.0) -> np.ndarray:
    """Moments that earn credit: best m first, each at least `spacing_m`
    along the route from those already taken (and `feature_spacing_m` from
    any taken moment of the same named feature), at most `cap`. Returned in
    route order."""
    feature = [None] * len(ids) if feature is None else list(feature)
    order = sorted(range(len(ids)), key=lambda k: (-m[k], pos[k]))
    take: list[int] = []
    for k in order:
        if len(take) >= cap:
            break
        if all(abs(pos[k] - pos[j]) >= (feature_spacing_m if feature[k] is not None and feature[k] == feature[j]
                                        else spacing_m) for j in take):
            take.append(k)
    take.sort(key=lambda k: pos[k])
    return np.asarray([ids[k] for k in take], dtype=np.int64)


def moment_cap(cfg: dict, t0: float) -> int:
    """Most moments one route is credited with: moments_per_hour per hour of
    the fastest time t0, at least moments_min_cap."""
    return max(int(cfg.get("moments_min_cap", 1)), int(np.floor(cfg["moments_per_hour"] * t0 / 3600)))


def credit_passed(ids: np.ndarray, pos: np.ndarray, m: np.ndarray, mom: Moments, cfg: dict,
                  t0: float) -> np.ndarray:
    """The passed moments that earn credit, in route order; `m` is the value
    per id. Town centers are capped apart from the rest and need no spacing
    from them, so a lakefront village earns both its lake and its main street."""
    town = mom.is_town[ids]
    take = []
    for sel, spacing_km, cap in ((~town, cfg["moment_spacing_km"], moment_cap(cfg, t0)),
                                 (town, 0.0, max(1, int(cfg.get("towns_per_hour", 2.0) * t0 / 3600)))):
        feat = mom.body[ids[sel]] if mom.body is not None else None
        take.append(credit_moments(ids[sel], pos[sel], m[sel], spacing_km * 1000, cap, feat,
                                   cfg.get("feature_spacing_km", 0.0) * 1000))
    return ids[np.isin(ids, np.concatenate(take))]


def moment_points(m: np.ndarray, cfg: dict) -> float:
    """Points for credited moments: sum of m ** moment_power. A power above 1
    pays a strong moment (m = 1) in full and a marginal one (m = 0.5) a
    fraction, so a route earns more by passing better moments, not just
    more of them."""
    m = np.asarray(m, dtype=np.float64)
    return float(np.sum(m ** float(cfg.get("moment_power", 1.0)))) if len(m) else 0.0


def _history_active(history: HistoryBias | None, ctx: Context) -> bool:
    if history is None:
        return False
    from .history import is_history_active

    return is_history_active(history, n_edges=ctx.g.n_edges, n_moments=len(ctx.moments.id))


def history_factors(history: HistoryBias | None, ctx: Context) -> tuple[np.ndarray | None, np.ndarray | None]:
    """What the drives already made multiply each edge's cost and each
    moment's points by; (None, None) without an active history."""
    if not _history_active(history, ctx):
        return None, None
    return (1.0 + float(history.edge_penalty) * np.asarray(history.edge_strength, dtype=np.float64),
            1.0 / (1.0 + float(history.moment_penalty) * np.asarray(history.moment_strength, dtype=np.float64)))


def score_route(
    sr: ScenicRoute,
    ctx: Context,
    t0: float,
    s_fast: float,
    *,
    history: HistoryBias | None = None,
) -> ScenicRoute:
    cfg = ctx.cfg
    e = sr.route.edges
    t = ctx.g.time_s[e]
    sr.ratio = sr.route.time_s / t0
    sr.scenic_min = float(np.sum(t * np.maximum(0.0, ctx.S[e] - s_fast)) / 60)
    sr.mean_S = float(np.sum(t * ctx.S[e]) / max(t.sum(), 1e-9))
    ids, pos = passed_moments(sr.route, ctx.g, ctx.moments, cfg)
    cred = credit_passed(ids, pos, ctx.moments.m[ids], ctx.moments, cfg, t0)
    sr.passed = [int(i) for i in ids]
    sr.moments = [int(i) for i in cred]
    sr.moment_pts = raw_moment_pts = moment_points(ctx.moments.m[cred], cfg)
    sr.score = raw_score = sr.scenic_min + cfg["moment_minutes"] * raw_moment_pts
    sr.history = None
    if not _history_active(history, ctx):
        return sr

    p = float(cfg.get("moment_power", 1.0))
    P = float(history.edge_penalty)
    M = float(history.moment_penalty)
    H_e = np.asarray(history.edge_strength, dtype=np.float64)
    H_m = np.asarray(history.moment_strength, dtype=np.float64)

    eff_m = ctx.moments.m[ids] * (1.0 / (1.0 + M * H_m[ids])) ** (1.0 / p) if p > 0.0 else ctx.moments.m[ids]
    cred = credit_passed(ids, pos, eff_m, ctx.moments, cfg, t0)
    sr.moments = [int(i) for i in cred]
    sr.moment_pts = float(np.sum((ctx.moments.m[cred] ** p) * (1.0 / (1.0 + M * H_m[cred]))))
    tot_t = float(t.sum())
    R = float(np.sum(t * H_e[e]) / tot_t) if tot_t > 0.0 else 0.0
    sr.score = (sr.scenic_min + cfg["moment_minutes"] * sr.moment_pts) / (1.0 + P * R)
    ue = np.unique(e)
    repeated_km = float(ctx.g.length_m[ue[H_e[ue] > 0.0]].sum() / 1000.0) if len(ue) else 0.0
    sr.history = {
        "raw_score": float(raw_score),
        "raw_moment_points": float(raw_moment_pts),
        "history_exposure": float(R),
        "repeated_km": float(repeated_km),
    }
    return sr


# --------------------------------------------------------------------------
# Search


REACH_MS = 15.5  # straight-line speed (m/s) that turns a trip's distance into a first guess of its time
MAX_DRIVE_MIN = 360.0  # when the [route] section of the config has no max_minutes


class DriveTooLong(ValueError):
    """Even the fastest route takes as long as the longest drive allowed, or longer."""

    def __init__(self, fastest_min: float, limit_min: float):
        self.fastest_min, self.limit_min = float(fastest_min), float(limit_min)
        super().__init__(f"This drive is too long: even the fastest route takes about {duration(fastest_min)}, and "
                         f"drives must stay under {duration(limit_min)}. Pick a shorter drive.")


def duration(minutes: float) -> str:
    """Minutes in words: "45 min", "6 h", "7 h 10 min"."""
    h, m = divmod(int(round(minutes)), 60)
    return " ".join(x for x in (f"{h} h" if h else "", f"{m} min" if m or not h else "") if x)


@dataclass
class SearchResult:
    a: tuple
    b: tuple
    snap: dict
    t0: float
    s_fast: float
    fastest: ScenicRoute
    kept: list
    picks: dict  # budget -> ScenicRoute
    seconds: dict
    region_nodes: int
    via_candidates: int = 0
    spur_rejections: int = 0
    shared: dict = field(default_factory=dict)  # budget -> smaller budget whose pick it repeats
    history: dict | None = None
    truncated: bool = False  # the time budget ran out before every candidate was built


def route_overlap(a: Route, b: Route, length_m: np.ndarray) -> float:
    """Length of the edges two routes share over the longer route's length."""
    ea, eb = np.unique(a.edges), np.unique(b.edges)
    both = np.intersect1d(ea, eb, assume_unique=True)
    longer = max(length_m[ea].sum(), length_m[eb].sum())
    return float(length_m[both].sum() / longer) if longer > 0 else 1.0


def _pick_key(sr: ScenicRoute, *, use_history: bool = False):
    if use_history:
        exposure = float(sr.history["history_exposure"]) if sr.history is not None else 0.0
        return (round(sr.score, 9), -round(exposure, 9), -sr.route.time_s)
    return (round(sr.score, 9), -sr.route.time_s)


def choose_picks(
    routes: list,
    budgets,
    length_m: np.ndarray,
    max_overlap: float = 1.0,
    min_score_frac: float = 1.0,
    *,
    use_history: bool = False,
) -> tuple[dict, dict]:
    """The best route under each budget, smallest budget first. When the
    best under a larger budget is the same as, or shares more than
    `max_overlap` of its length with, a smaller budget's pick, take instead
    the best route under that budget that overlaps no earlier pick by more
    than `max_overlap`, scores at least `min_score_frac` of the best and
    takes longer than the largest earlier budget the best duplicates (so it
    uses the extra time). With none, the larger budget repeats the earlier
    pick it overlaps most; `shared` maps that budget to the earlier one.
    An earlier pick that is the fastest route (a smaller budget with
    nothing better) only blocks a best that is the fastest route itself;
    overlapping it is fine."""
    picks: dict = {}
    shared: dict = {}
    key_fn = (lambda sr: _pick_key(sr, use_history=True)) if use_history else _pick_key
    for b in sorted(budgets):
        under = sorted((sr for sr in routes if sr.ratio <= b + 1e-9), key=key_fn, reverse=True)
        best = under[0]
        earlier = [(pb, sr) for pb, sr in picks.items()
                   if pb not in shared and (sr.origin != "fastest" or sr is best)]
        ov = [(route_overlap(best.route, sr.route, length_m), pb) for pb, sr in earlier]
        if not ov or max(ov)[0] <= max_overlap:
            picks[b] = best
            continue
        floor = min_score_frac * best.score
        dup = max(pb for o, pb in ov if o > max_overlap)
        alt = next((sr for sr in under[1:] if sr.score >= floor - 1e-9 and sr.ratio > dup + 1e-9
                    and all(route_overlap(sr.route, e.route, length_m) <= max_overlap for _, e in earlier)), None)
        if alt is not None:
            picks[b] = alt
        else:
            pb = max(ov)[1]
            picks[b] = picks[pb]
            shared[b] = pb
    return picks, shared


class _Kept:
    def __init__(self, cap_s: float, cfg: dict, g: RoadGraph | None = None):
        self.g = g
        self.cap_s = cap_s
        self.cfg = cfg
        self.spur_rejections = 0
        self.routes: list[ScenicRoute] = []
        self._seen: set = set()

    def add(self, route: Route | None, origin: str, vias=()) -> bool:
        if route is None or route.time_s > self.cap_s + 1e-6:
            return False
        k = hash(route.edges.tobytes())
        if k in self._seen:
            return False
        self._seen.add(k)
        if origin != "fastest" and has_spur(route, self.cfg.get("spur_radius_m", 150.0),
                                           self.cfg.get("spur_min_distance_m", 1500.0),
                                           ramp_segments(self.g, route) if self.g is not None else None):
            self.spur_rejections += 1
            return False
        self.routes.append(ScenicRoute(route=route, origin=origin, vias=tuple(vias)))
        return True


def _build_via(g: RoadGraph, G: CostGraph, src: int, dst: int, vias: list,
               limit=lambda a, b: np.inf) -> Route | None:
    """Route src -> via arc 1 -> ... -> dst with legs on G's shortest paths.
    A via is (tail, head, arc, moment id); nodes are rows of G. `limit(a, b)`
    bounds the search for the leg a -> b; None when a leg needs more."""
    arcs, cur = [], src
    for tail, head, arc, _ in [*vias, (dst, None, None, None)]:
        leg = G.arcs_on(cur, tail, limit(cur, tail))
        if leg is None:
            return None
        arcs += [leg] if arc is None else [leg, [arc]]
        cur = head
    return g.route_of(G.aset.nodes[src], np.concatenate(arcs))


def _top_distinct(order, feats, n: int) -> list:
    """The first n of `order`, at most one per named feature (feats aligned
    with order; None = unnamed, always distinct)."""
    out, seen = [], set()
    for i, f in zip(order, feats):
        if len(out) >= n:
            break
        if f is not None:
            if f in seen:
                continue
            seen.add(f)
        out.append(int(i))
    return out


def _via_time(g: RoadGraph, T: CostGraph, src: int, dst: int, vias: list) -> float:
    tot = 0.0
    cur = src
    for tail, head, arc, _ in vias:
        tot += T.cost(cur, tail) + g.time_s[g.arc_edge[arc]]
        cur = head
    return float(tot + T.cost(cur, dst))


def find_region(g: RoadGraph, src: int, dst: int, cap: float, max_s: float) -> tuple | None:
    """(nodes, times from src, times to dst, time of the fastest route): all
    nodes a route within `cap` times the fastest and `max_s` can pass, about
    in the order it would. None when there is no route at all."""
    m, back = g._matrix(g.time_s)[0], g.rev_time_matrix()
    crow_m = float(haversine_m(g.node_lon[src], g.node_lat[src], g.node_lon[dst], g.node_lat[dst]))

    def bound(t0: float) -> float:
        return min(cap * t0, max_s) * (1 + 1e-9) + 1e-6

    # Every such node is within `reach` of A or within the rest of the bound of B. Two circles
    # that size meet on the fastest route. `reach` is a guess at half the bound.
    reach = min(max(cap / 2 * crow_m / REACH_MS, 450.0), bound(np.inf) / 2)
    dA = dijkstra(m, directed=True, indices=src, limit=reach)
    if np.isfinite(dA[dst]):  # B is that near: no need to look so far
        reach = min(reach, bound(float(dA[dst])) / 2 + 1e-3)  # with room for rounding
        dA[dA > reach] = np.inf
    need, rest = reach, -1.0
    while rest < max(need, 0.0):
        rest = max(need, 0.0)
        dB = dijkstra(back, directed=True, indices=dst, limit=rest)
        t0 = float((dA + dB).min())
        need = bound(t0) - reach
    if not t0 < max_s:
        t0 = float(dijkstra(m, directed=True, indices=src)[dst])
        if not np.isfinite(t0):
            return None
        if t0 >= max_s:  # or else one long road joins the circles
            raise DriveTooLong(t0 / 60, max_s / 60)
    nodes = np.flatnonzero(np.isfinite(dA) | np.isfinite(dB)).astype(np.int32)
    low, high = np.minimum(dA[nodes], reach), np.minimum(dB[nodes], rest)  # never more than the true times
    keep = np.flatnonzero(low + high <= bound(t0))
    along = ((low + rest - high)[keep] * (65535 / (reach + rest))).astype(np.uint16)
    nodes = nodes[keep[np.argsort(along, kind="stable")]]
    del low, high, keep, along
    from_a = carry_on(dA, m, back, nodes, bound(t0))
    del dA
    keep = np.flatnonzero(from_a + np.minimum(dB[nodes], rest) <= bound(t0))
    nodes, from_a = nodes[keep], from_a[keep]
    to_b = carry_on(dB, back, m, nodes, bound(t0))
    t0 = float(from_a[nodes == dst][0])
    keep = np.flatnonzero(from_a + to_b <= bound(t0))
    return nodes[keep], from_a[keep], to_b[keep], t0


def search(
    ctx: Context,
    a_latlon,
    b_latlon,
    log=None,
    *,
    history: HistoryBias | None = None,
    time_budget_s: float | None = None,
) -> SearchResult | None:
    """`time_budget_s`: stop building candidate routes this long after the
    start and pick among those built so far (`truncated` is then true). The
    fastest route is always built; candidates come in a fixed order, so a
    larger budget only ever adds routes. None (default): build them all.

    No route longer than cfg["max_minutes"] is built or returned. Raises
    DriveTooLong when the fastest route already takes that long."""
    g, S, mom, cfg = ctx.g, ctx.S, ctx.moments, ctx.cfg
    edge_mult, q_mom = history_factors(history, ctx)
    hist_active = edge_mult is not None
    secs: dict[str, float] = {}
    t_start = time.monotonic()
    truncated = False

    def late() -> bool:
        return time_budget_s is not None and time.monotonic() - t_start > time_budget_s

    budgets = sorted(cfg["budgets"])
    cap = budgets[-1]
    max_s = 60.0 * float(cfg.get("max_minutes", MAX_DRIVE_MIN))
    src, ds = g.snap(*a_latlon)
    dst, dd = g.snap(*b_latlon)
    snap = {"from_node": src, "from_snap_m": ds, "to_node": dst, "to_snap_m": dd}
    if src == dst:
        return None

    # 1. fastest and the region under the cap
    found = find_region(g, src, dst, cap, max_s)
    if found is None:
        return None
    nodes, from_a, to_b, t0 = found
    cap_s, region_nodes = min(cap * t0, max_s), len(nodes)
    # nodes are rows from here on
    aset = Roads(g, nodes, np.concatenate([[src, dst], g.u[mom.edge], g.v[mom.edge]]))
    a_, b_ = aset.row[[src, dst]].tolist()
    here = aset.row[nodes] >= 0
    dA_r, dB_r = from_a[here], to_b[here]
    del found, from_a, to_b, here, nodes
    secs["region"] = time.monotonic() - t_start

    def charges(used: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
        """What every run costs at lambda 0, and how much more with each unit of lambda."""
        part, first = aset.part, aset.first
        if used is not None:  # only the runs along these edges differ from `plain`
            runs = np.flatnonzero(np.logical_or.reduceat(used[g.arc_edge[part]], first[:-1]))
            at, count = in_rows(first, runs)
            part, first = part[at], np.append(0, np.cumsum(count))
        edge = g.arc_edge[part]
        cost = g.time_s[edge]
        if edge_mult is not None:
            cost *= edge_mult[edge]
        if used is not None:
            cost[used[edge]] *= 1 + cfg["reuse_penalty"]
        flat = np.add.reduceat(cost, first[:-1])
        dull = S[edge]
        cost *= np.subtract(1, dull, out=dull)
        rise = np.add.reduceat(cost, first[:-1])
        if used is None:
            return flat, rise
        out = plain[0].copy(), plain[1].copy()
        out[0][runs], out[1][runs] = flat, rise
        return out

    def path_cost(edges: np.ndarray, lam: float, used: np.ndarray | None = None) -> float:
        """What `charges` makes these edges cost at `lam`, with room for rounding."""
        cost = g.time_s[edges] * (1 + lam * (1 - S[edges]))
        if edge_mult is not None:
            cost = cost * edge_mult[edges]
        if used is not None:
            cost = cost * (1 + cfg["reuse_penalty"] * used[edges])
        return float(cost.sum()) * (1 + 1e-9) + 1e-6

    ahead: dict[float, np.ndarray] = {}  # cost to B from every node, at a few lambdas

    def best_routes(lams, guides, used: np.ndarray | None = None):
        """Cheapest route at each of `lams`, in order. A tree to B from everywhere gives the ones at `guides`.
        Costs grow linearly with lambda, so between two lambdas of `ahead` the blend of the costs to B never
        exceeds the true one, and it steers the search for the others (A*)."""
        paths, (flat, rise) = {}, plain if used is None else charges(used)

        def best_cost(lam: float) -> float:
            """The most the cheapest route can cost: no more than any built so far."""
            return min(path_cost(sr.edges, lam, used) for sr in kept.routes)

        for lam in guides:
            G = GV if lam == lam_v and used is None else aset.graph(flat + lam * rise)
            known = np.inf if G is GV else best_cost(lam)
            if G._goal is None:
                G.lead_to(b_, known)
            ahead[lam], paths[lam] = np.minimum(G._goal[1], known), G.arcs_on(a_, b_)
        for lam in lams:
            if lam not in paths:
                G = aset.graph(flat + lam * rise)
                lo, hi = max(k for k in ahead if k <= lam), min(k for k in ahead if k >= lam)
                w = (lam - lo) / max(hi - lo, 1e-9)
                pot = (1 - w) * ahead[lo] + w * ahead[hi]
                m = charged(G.fwd, pot)
                known = best_cost(lam) - pot[a_]  # the best one is mostly found well before
                for limit in (known / 9, known / 3, known):
                    d, pred = dijkstra(m, directed=True, indices=a_, return_predecessors=True, limit=limit)
                    if np.isfinite(d[b_]):
                        break
                q = walk(pred, b_, a_)[::-1]
                paths[lam] = G.arcs_between(q[:-1], q[1:])
                del m, d, pred
            G = None  # make room for the next one
            yield lam, g.route_of(src, paths[lam])

    t1 = time.monotonic()
    T = aset.graph(aset.total(g.time_s[g.arc_edge[aset.part]]))
    T.aim(a_, b_, cap_s + 2e-3, dA_r, dB_r)
    fast = g.route_of(src, T.arcs_on(a_, b_), cost=t0)
    tt = g.time_s[fast.edges]
    s_fast = float(np.sum(tt * S[fast.edges]) / tt.sum())
    kept = _Kept(min(cap * fast.time_s, max_s), cfg, g)
    kept.add(fast, "fastest")

    # 2. lambda sweep
    lam_v = float(cfg["via_lambda"])
    plain = charges()
    GV = T if (lam_v == 0.0 and not hist_active) else aset.graph(plain[0] + lam_v * plain[1])
    ahead[0.0] = dB_r
    for lam, route in best_routes(cfg["lambdas"], {lam_v, max([*cfg["lambdas"], *cfg["alt_lambdas"], lam_v])}):
        if late():
            truncated = True
            break
        kept.add(route, f"lambda {lam:g}")
    secs["sweep"] = time.monotonic() - t1

    # 3. alternatives: penalise edges already used. Costs only rise from round to round, so the
    # trees of the first one still never exceed the costs in the next.
    t1 = time.monotonic()
    for r in range(int(cfg["alt_rounds"])):
        used = np.zeros(g.n_edges, bool)
        for sr in kept.routes:
            used[sr.route.edges] = True
        guides = {min(cfg["alt_lambdas"]), max(cfg["alt_lambdas"])} if r == 0 and cfg["alt_lambdas"] else ()
        for lam, route in best_routes(cfg["alt_lambdas"], guides, used):
            if late():
                truncated = True
                break
            kept.add(route, f"alt lambda {lam:g} #{r + 1}")
    secs["alternatives"] = time.monotonic() - t1
    ahead.clear()
    del plain

    # 4. via moments
    t1 = time.monotonic()
    on_fast = set(passed_moments(fast, g, mom, cfg)[0].tolist())
    # a town and the lake it is named after are different features
    feat = np.full(len(mom.id), None, dtype=object)
    if mom.body is not None:
        feat[:] = [f"town {b}" if t and b is not None else b for b, t in zip(mom.body, mom.is_town)]
    fast_feats = {feat[i] for i in on_fast} - {None}
    m_by_id = mom.m ** float(cfg.get("moment_power", 1.0))
    if q_mom is not None:
        m_by_id = m_by_id * q_mom
    # every moment, both directions of its best edge: (tail, head, arc, id)
    near = np.flatnonzero((aset.row[g.u[mom.edge]] >= 0) & (aset.row[g.v[mom.edge]] >= 0))
    near = near[[int(i) not in on_fast and f not in fast_feats for i, f in zip(mom.id[near], feat[near])]]
    cand = np.concatenate([np.column_stack([arcs, mom.id[near]]) for arcs in edge_arcs(g, mom.edge[near])])
    cand = cand[cand[:, 0] >= 0]
    cand = np.column_stack([aset.row[g.arc_tail[cand[:, 0]]], aset.row[g.arc_head[cand[:, 0]]], cand])
    cand = cand[np.argsort(cand[:, 3], kind="stable")]
    via_arcs = cand
    seeds: list[tuple] = []
    if len(via_arcs):
        vt = dA_r[via_arcs[:, 0]] + g.time_s[g.arc_edge[via_arcs[:, 2]]] + dB_r[via_arcs[:, 1]]
        ok = np.isfinite(vt) & (vt <= cap_s)
        via_arcs, vt = via_arcs[ok], vt[ok]
        # best direction per moment
        order = np.lexsort((vt, via_arcs[:, 3]))
        first = np.ones(len(order), bool)
        first[1:] = via_arcs[order[1:], 3] != via_arcs[order[:-1], 3]
        best = order[first]
        via_arcs, vt = via_arcs[best], vt[best]
        extra = np.maximum((vt - t0) / 60, cfg["via_min_extra_min"])
        rank = m_by_id[via_arcs[:, 3]] / extra
        mid = via_arcs[:, 3]
        top = np.argsort(-rank, kind="stable")
        pick = _top_distinct(top, feat[mid[top]], int(cfg["via_top"]))
        lo = 1.0
        for hi in budgets:
            band = np.flatnonzero((vt / t0 > lo) & (vt / t0 <= hi))
            band = band[np.argsort(-rank[band], kind="stable")]
            pick += _top_distinct(band, feat[mid[band]], int(cfg["via_top_per_band"]))
            lo = hi
        seen = set()
        for i in pick:
            if int(i) not in seen:
                seen.add(int(i))
                seeds.append(tuple(int(v) for v in via_arcs[i]))
    secs["via_rank"] = time.monotonic() - t1

    t1 = time.monotonic()
    if GV is not T:
        GV.aim(a_, b_)
        GV.MAX_TREES = 2  # each leg is driven once or twice

    def leg_cost(a: int, b: int) -> float:
        """How far to look for the scenic way a -> b: up to the cost of the fastest one."""
        q = None if a == a_ or b == b_ else T.arcs_on(a, b)
        return np.inf if q is None else path_cost(g.arc_edge[q], lam_v)

    for seed in seeds:
        seq = [seed]
        for step in range(int(cfg["via_max_moments"])):
            if late():
                truncated = True
                break
            ids = "+".join(str(v[3]) for v in seq)
            rv = _build_via(g, GV, a_, b_, seq, leg_cost)
            kept.add(rv, f"via {ids} (lambda {lam_v:g})", [v[3] for v in seq])
            rt = _build_via(g, T, a_, b_, seq)
            kept.add(rt, f"via {ids} (fastest legs)", [v[3] for v in seq])
            if step + 1 >= int(cfg["via_max_moments"]) or len(via_arcs) == 0:
                break
            # next moment: best insertion into the current sequence
            cur_T = _via_time(g, T, a_, b_, seq)
            have = {v[3] for v in seq}
            base = rv if rv is not None else rt
            if base is not None:
                have |= set(passed_moments(base, g, mom, cfg)[0].tolist())
            all_arcs = cand
            have_f = {feat[i] for i in have} - {None}
            all_arcs = all_arcs[~np.isin(all_arcs[:, 3], list(have))
                                & ~np.isin(feat[all_arcs[:, 3]], list(have_f))]
            if len(all_arcs) == 0:
                break
            t_all = g.time_s[g.arc_edge[all_arcs[:, 2]]]
            worth = m_by_id[all_arcs[:, 3]]
            anchors = [(None, a_)] + [(v[0], v[1]) for v in seq] + [(b_, None)]
            tail, head = all_arcs[:, 0], all_arcs[:, 1]
            # The times from A and to B bound every time from below: to a moment from the end of
            # the leg before the gap, and from it to the start of the leg after.
            gaps = [(p, q, T.cost(p, q), np.maximum(np.maximum(dA_r[tail] - dA_r[p], dB_r[p] - dB_r[tail]), 0),
                     np.maximum(np.maximum(dA_r[q] - dA_r[head], dB_r[head] - dB_r[q]), 0))
                    for (_, p), (q, _) in zip(anchors, anchors[1:])]
            least = np.min([to + t_all + on - leg for _, _, leg, to, on in gaps], axis=0) - 1e-3
            # Look at small detours first: once the best of them beats what every other
            # moment could earn past them, there is no need to look further.
            reach, j, room = 150.0, None, cap_s - cur_T
            while True:
                best_delta = np.full(len(all_arcs), np.inf)
                best_gap = np.zeros(len(all_arcs), np.int64)
                for gi, (p, q, leg, to, on) in enumerate(gaps):
                    look = min(reach, room) + leg + 1e-3 - t_all
                    k = np.flatnonzero(to + on <= look)
                    if not len(k):
                        continue
                    most = look[k] - on[k]  # the time a moment may be away from p
                    dP = T.dist(p, tail[k], limit=np.max(most + dB_r[tail[k]]) - dB_r[p], radius=most.max())
                    k, dP = k[dP <= most], dP[dP <= most]
                    if not len(k):
                        continue
                    most = look[k] - dP
                    dQ = T.dist(q, head[k], reverse=True, limit=np.max(most + dA_r[head[k]]) - dA_r[q],
                                radius=most.max())
                    # to the microsecond: a moment driven out and back costs the same in either
                    # direction, and rounding noise must not choose between them
                    d = np.round(dP + t_all[k] + dQ - leg, 6)
                    better = d < best_delta[k]
                    best_delta[k[better]] = d[better]
                    best_gap[k[better]] = gi
                f = np.flatnonzero((best_delta <= reach) & (cur_T + best_delta <= cap_s))
                enough = np.full(len(all_arcs), np.inf)
                if len(f):
                    rk = worth[f] / np.maximum(best_delta[f] / 60, cfg["via_min_extra_min"])
                    j = f[int(np.argmax(rk))]
                    enough = 60 * worth / rk.max()
                more = (best_delta > reach) & (enough >= reach) & (least <= np.minimum(enough, room))
                if reach >= room or not more.any():
                    break
                reach = min(4 * reach, 1.001 * enough[more].max())
            if j is None:
                break
            seq = seq[:best_gap[j]] + [tuple(int(v) for v in all_arcs[j])] + seq[best_gap[j]:]
    via_candidates = int(len(via_arcs))
    del T, GV, aset
    secs["via_build"] = time.monotonic() - t1

    # 5. score and pick
    t1 = time.monotonic()
    score_hist = history if hist_active else None
    for sr in kept.routes:
        score_route(sr, ctx, t0, s_fast, history=score_hist)
    fastest = kept.routes[0]
    picks, shared = choose_picks(
        kept.routes,
        budgets,
        g.length_m,
        cfg.get("pick_max_overlap", 1.0),
        cfg.get("pick_min_score_frac", 1.0),
        use_history=hist_active,
    )
    secs["score"] = time.monotonic() - t1
    secs["total"] = time.monotonic() - t_start
    return SearchResult(
        a=tuple(a_latlon),
        b=tuple(b_latlon),
        snap=snap,
        t0=t0,
        s_fast=s_fast,
        fastest=fastest,
        kept=kept.routes,
        picks=picks,
        seconds={k: round(v, 2) for k, v in secs.items()},
        region_nodes=region_nodes,
        via_candidates=via_candidates,
        spur_rejections=kept.spur_rejections,
        shared=shared,
        history=dict(history.diagnostics) if hist_active and history is not None else None,
        truncated=truncated,
    )


# --------------------------------------------------------------------------
# Reporting


def main_roads(g: RoadGraph, route: Route, top: int = 4, min_km: float = 1.0) -> list[tuple[str, float]]:
    return [(lab, km) for lab, km in g.road_summary(route, top=top) if km >= min_km]


def describe(ctx: Context, sr: ScenicRoute, stops: dict[int, Stop] | None = None) -> dict:
    """The route's numbers and its credited moments, each at the point where
    the route meets it (`moment_stops`, passed in when already at hand)."""
    mom = ctx.moments
    if stops is None:
        stops = moment_stops(sr.route, ctx.g, mom, sr.moments, ctx.cfg["moment_radius_m"])
    pos = lambda i: (stops[i].lat, stops[i].lon) if i in stops else (float(mom.lat[i]), float(mom.lon[i]))  # noqa: E731
    out = {
        "origin": sr.origin,
        "minutes": round(sr.minutes, 1), "ratio": round(sr.ratio, 3), "km": round(sr.km, 1),
        "scenic_minutes": round(sr.scenic_min, 1), "moment_points": round(sr.moment_pts, 2),
        "score": round(sr.score, 1), "mean_S": round(sr.mean_S, 3),
        "moments": [{"id": int(i), "type": str(mom.type[i]), "m": round(float(mom.m[i]), 2),
                     "label": stop_label(ctx.g, mom, i, stops.get(i)), "lat": round(pos(i)[0], 5),
                     "lon": round(pos(i)[1], 5)} for i in sr.moments],
        "moments_passed": len(sr.passed),
        "roads": [(lab, round(km, 1)) for lab, km in main_roads(ctx.g, sr.route, top=6)],
    }
    if sr.history is not None:
        out["history"] = {
            "raw_score": round(float(sr.history["raw_score"]), 1),
            "raw_moment_points": round(float(sr.history["raw_moment_points"]), 2),
            "history_exposure": round(float(sr.history["history_exposure"]), 4),
            "repeated_km": round(float(sr.history["repeated_km"]), 2),
        }
    return out


def result_json(ctx: Context, res: SearchResult) -> dict:
    out = {
        "from": list(res.a), "to": list(res.b), "snap_m": [round(res.snap["from_snap_m"]), round(res.snap["to_snap_m"])],
        "t0_min": round(res.t0 / 60, 1), "S_fast": round(res.s_fast, 3), "kept": len(res.kept),
        "region_nodes": res.region_nodes, "via_candidates": res.via_candidates, "seconds": res.seconds,
        "spur_rejections": res.spur_rejections,
        "fastest": describe(ctx, res.fastest),
        "picks": {f"+{round((b - 1) * 100)}%": describe(ctx, sr) for b, sr in res.picks.items()},
        "shared": {f"+{round((b - 1) * 100)}%": f"+{round((pb - 1) * 100)}%" for b, pb in res.shared.items()},
    }
    if res.history is not None:
        out["history"] = dict(res.history)
    return out


def point_feature(lat, lon, props: dict) -> dict:
    return {"type": "Feature", "properties": props,
            "geometry": {"type": "Point", "coordinates": [float(lon), float(lat)]}}


def moment_features(ctx: Context, ids) -> list[dict]:
    mom = ctx.moments
    return [point_feature(mom.lat[i], mom.lon[i], {"role": "moment", "id": int(i), "type": str(mom.type[i]),
                                                   "m": round(float(mom.m[i]), 2), "label": str(mom.label[i])})
            for i in sorted(ids)]


def route_feature(ctx: Context, sr: ScenicRoute, props: dict, meta=None) -> dict:
    """The route as a LineString with `props` and its ordered edge and node
    index paths, plus the trip history record when `meta` describes the trip."""
    props = {**props, "edge_path": [int(e) for e in sr.edges], "node_path": [int(n) for n in sr.nodes]}
    props["roads"] = [list(r) for r in props["roads"]]
    if meta is not None:
        from .history import build_history_v1_payload

        props["history_v1"] = build_history_v1_payload(ctx, sr, metadata=meta)
    return {"type": "Feature", "properties": props,
            "geometry": {"type": "LineString", "coordinates": [list(p) for p in sr.route.geometry]}}


def geojson(ctx: Context, res: SearchResult, *, include_history: bool = False) -> dict:
    """Fastest route and the budget picks as LineStrings (with the ordered
    edge and node index paths), and the credited moments as Points."""
    emit_history = bool(include_history or res.history is not None)
    if emit_history:
        from .history import TripMetadata
    feats = []
    rows = [("fastest", None, res.fastest)] + [(f"+{round((b - 1) * 100)}%", float(b), sr) for b, sr in res.picks.items()]
    for role, budget_ratio, sr in rows:
        props = {"role": role, **describe(ctx, sr)}
        meta = None
        if emit_history:
            meta = TripMetadata(
                mode="route",
                budget_ratio=budget_ratio,
                metadata={"role": role, "origin": sr.origin},
            )
        feats.append(route_feature(ctx, sr, props, meta))
    feats += moment_features(ctx, {i for _, _, sr in rows for i in sr.moments})
    return {"type": "FeatureCollection", "features": feats}


def format_table(ctx: Context, res: SearchResult) -> str:
    lines = [f"fastest {res.t0 / 60:.1f} min, S_fast {res.s_fast:.3f}; {len(res.kept)} routes kept "
             f"({res.region_nodes:,} nodes under the cap, {res.via_candidates} via moments); "
             f"search {res.seconds['total']:.1f} s"]
    rows = [("fastest", res.fastest)] + [(f"+{round((b - 1) * 100)}%", sr) for b, sr in res.picks.items()]
    lines.append(f"{'':8s} {'min':>6s} {'ratio':>6s} {'km':>6s} {'scenic':>7s} {'mom':>4s} {'score':>6s}  roads")
    for role, sr in rows:
        roads = ", ".join(f"{lab} {km:.0f} km" for lab, km in main_roads(ctx.g, sr.route))
        lines.append(f"{role:8s} {sr.minutes:6.1f} {sr.ratio:6.2f} {sr.km:6.1f} {sr.scenic_min:7.1f} "
                     f"{len(sr.moments):4d} {sr.score:6.1f}  {roads}")
        for i in sr.moments:
            lines.append(f"{'':10s}- {ctx.moments.type[i]} {ctx.moments.m[i]:.2f}: {ctx.moments.label[i]}")
        lines.append(f"{'':10s}({sr.origin})")
    return "\n".join(lines)


# Map colours: the fastest route is the neutral baseline; the three picks take
# the first three categorical slots (they validate all-pairs for CVD).
_INK, _INK2, _MUTED, _SURFACE = "#0b0b0b", "#52514e", "#b9b8b2", "#fcfcfb"
_PICK_COLOURS = ("#2a78d6", "#eb6834", "#1baf7a")


def plot_routes(ctx: Context, res: SearchResult, path: Path, title: str | None = None) -> Path:
    """PNG map: context roads (motorway to secondary) in grey, the fastest
    route in dark grey, the budget picks in colour, and the moments the
    picks are credited with as numbered markers listed on the right."""
    rows = [("fastest", res.fastest)] + [(f"+{round((b - 1) * 100)}%", sr) for b, sr in res.picks.items()]
    # nested widths so shared stretches show every route: the fastest is a
    # wide grey band underneath, then +50 %, +30 %, +15 % narrower on top
    widths = [7.0, 1.6, 3.0, 4.6]  # fastest, +15, +30, +50
    lines = [(sr, _MUTED if k == 0 else _PICK_COLOURS[(k - 1) % 3], widths[min(k, 3)], 3 + (len(rows) - k) if k else 2,
              f"{role:8s}{sr.minutes:4.0f} min  {sr.ratio:.2f}x  {sr.km:4.0f} km  {sr.scenic_min:3.0f} scenic min")
             for k, (role, sr) in enumerate(rows)]
    ends = res.fastest.route.geometry
    return plot_map(ctx, path, lines, rows[1:], {"A": ends[0], "B": ends[-1]},
                    title=title or f"{res.t0 / 60:.0f}-minute fastest route and the best route under each budget",
                    heading="Moments credited to the picks",
                    foot="Thin grey: motorway to secondary roads. Wide grey band: fastest route. "
                         "Dots: credited moments (water, vista, gorge, OSM viewpoint, town center).")


def plot_map(ctx: Context, path: Path, lines: list[tuple], picks: list[tuple[str, ScenicRoute]], marks: dict,
             *, title: str, heading: str, foot: str, pin=None, in_view=()) -> Path:
    """PNG map of `lines` (route, colour, width, z-order, legend text) over the
    context roads, with lettered `marks` and the `pin` at (lon, lat), and the
    moments of the named `picks` as numbered markers listed on the right."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import matplotlib.patheffects as pe
    from matplotlib.collections import LineCollection

    g = ctx.g
    pts = np.concatenate([np.asarray(sr.route.geometry) for sr, *_ in lines] + [np.asarray([p]) for p in in_view])
    lo0, la0 = pts.min(0)
    lo1, la1 = pts.max(0)
    pad_lo, pad_la = 0.06 * (lo1 - lo0) + 0.02, 0.06 * (la1 - la0) + 0.02
    lo0, lo1, la0, la1 = lo0 - pad_lo, lo1 + pad_lo, la0 - pad_la, la1 + pad_la
    aspect = 1 / np.cos(np.radians(0.5 * (la0 + la1)))
    map_w = 8.4  # inches
    map_h = float(np.clip(map_w * aspect * (la1 - la0) / max(lo1 - lo0, 1e-6), 3.5, 10.0))
    fig_w, fig_h = map_w + 4.6, max(map_h, 5.5) + 1.0
    fig = plt.figure(figsize=(fig_w, fig_h), dpi=150, facecolor=_SURFACE)
    ax = fig.add_axes([0.25 / fig_w, (fig_h - 0.6 - map_h) / fig_h, map_w / fig_w, map_h / fig_h],
                      facecolor=_SURFACE)
    side = fig.add_axes([(map_w + 0.45) / fig_w, 0.4 / fig_h, 4.0 / fig_w, (fig_h - 1.0) / fig_h],
                        facecolor=_SURFACE)
    side.axis("off")

    # context roads in view
    if g.edges_table is not None and g.geom_off is not None:
        hw = np.asarray(g.edges_table.column("highway").to_pylist(), dtype=object)
        keep = np.isin(hw, ["motorway", "trunk", "primary", "secondary"])
        ulo, ula = g.node_lon[g.u], g.node_lat[g.u]
        keep &= (ulo > lo0) & (ulo < lo1) & (ula > la0) & (ula < la1)
        segs = []
        for e in np.flatnonzero(keep):
            a, b = g.geom_off[e], g.geom_off[e + 1]
            segs.append(np.column_stack([g.geom_lon[a:b], g.geom_lat[a:b]]))
        ax.add_collection(LineCollection(segs, colors=_MUTED, linewidths=0.4, zorder=1))

    handles = []
    for sr, colour, width, zorder, label in lines:
        xy = np.asarray(sr.route.geometry)
        handles += ax.plot(xy[:, 0], xy[:, 1], color=colour, lw=width, zorder=zorder,
                           solid_capstyle="round", solid_joinstyle="round", label=label)
    for lab, (x, y) in marks.items():
        ax.plot(x, y, "o", ms=9, color=_INK, mec=_SURFACE, mew=2, zorder=10)
        ax.annotate(lab, (x, y), xytext=(7, 7), textcoords="offset points", fontsize=11, weight="bold",
                    color=_INK, zorder=11)
    if pin is not None:
        ax.plot(*pin, "D", ms=8, color="#b8421f", mec=_SURFACE, mew=1.5, zorder=10)
        ax.annotate("P", pin, xytext=(7, -11), textcoords="offset points", fontsize=10, weight="bold",
                    color="#b8421f", zorder=11)

    # credited moments of the picks, numbered
    mom = ctx.moments
    shown = list(dict.fromkeys(i for _, sr in picks for i in sr.moments))
    for n, i in enumerate(shown, 1):
        ax.plot(mom.lon[i], mom.lat[i], "o", ms=7, color=_INK, mec=_SURFACE, mew=1.5, zorder=12)
        off = ((6, 4), (6, -11), (-14, 4), (-14, -11))[n % 4]
        ax.annotate(str(n), (mom.lon[i], mom.lat[i]), xytext=off, textcoords="offset points", fontsize=8,
                    color=_INK, zorder=13, path_effects=[pe.withStroke(linewidth=2.5, foreground=_SURFACE)])

    ax.set_xlim(lo0, lo1)
    ax.set_ylim(la0, la1)
    ax.set_aspect(aspect)
    ax.set_xticks([])
    ax.set_yticks([])
    for s in ax.spines.values():
        s.set_color(_MUTED)
    fig.text(0.25 / fig_w, 1 - 0.35 / fig_h, title, fontsize=13, color=_INK, weight="bold", va="center")
    leg = side.legend(handles=handles, loc="upper left", bbox_to_anchor=(0, 1), fontsize=8, frameon=False,
                      labelcolor=_INK, prop={"family": "monospace", "size": 7.5}, handlelength=2.2)
    leg._legend_box.align = "left"

    text = [heading, ""]
    for n, i in enumerate(shown, 1):
        who = ",".join(role for role, sr in picks if i in sr.moments)
        lab = str(mom.label[i])
        lab = lab if len(lab) <= 46 else lab[:45] + "..."
        text.append(f"{n:2d}  {lab}")
        text.append(f"    {mom.type[i]} {mom.m[i]:.2f}  ({who})")
    side.text(0, 0.80, "\n".join(text[:60]), va="top", ha="left", fontsize=7.5, family="monospace", color=_INK)
    fig.text(0.25 / fig_w, 0.15 / fig_h, foot, fontsize=8, color=_INK2)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path, facecolor=_SURFACE)
    plt.close(fig)
    return path
