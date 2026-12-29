"""Shortest-path trees. `_trees.c`, compiled when the package is installed,
grows them without holding up other threads, so several can grow at once. On
a machine without a C compiler scipy does the same, more slowly."""

from __future__ import annotations

import ctypes
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from scipy.sparse import csgraph, csr_matrix

LIB = next(Path(__file__).parent.glob("_trees*.so"), None)
_grow = ctypes.CDLL(str(LIB)).grow_tree if LIB else None
POOL = ThreadPoolExecutor(2, "scenic-trees")  # more take memory and gain little


def side_by_side(f, *args) -> list:
    """`map`, on two cores. `f` must not call this again."""
    return list(POOL.map(f, *args))


def charged(m: csr_matrix, pot: np.ndarray) -> csr_matrix:
    """`m` for A*: every arc also pays for how much `pot`, a lower bound of
    the cost still to go, grows along it. Shortest paths stay the same, and
    distances become the detour from the way `pot` points."""
    c = pot[m.indices]
    c -= np.repeat(pot, np.diff(m.indptr))
    c += m.data
    return csr_matrix((np.fmax(c, 0.0, out=c), m.indices, m.indptr), shape=m.shape)


def dijkstra(m: csr_matrix, root: int, limit: float = np.inf, paths: bool = False, pot: np.ndarray | None = None,
             ends=()):
    """Distances from `root` of all nodes within `limit`, or with `paths` those
    and the node before each. `pot`: as if on `charged(m, pot)`. `ends`: only
    these nodes and the ways there are asked for, the rest may be unfinished."""
    if _grow is None:
        m = m if pot is None else charged(m, pot)
        for look in sorted({limit / 9, limit / 3, limit} if len(ends) else {limit}):  # the ends are mostly near
            out = csgraph.dijkstra(m, indices=root, limit=look, return_predecessors=paths)
            if len(ends) and np.isfinite((out[0] if paths else out)[ends]).all():
                break
        return out
    dist, pred = np.empty(m.shape[0]), np.empty(m.shape[0], np.int32) if paths else None
    given = zip((m.indptr, m.indices, m.data, pot, ends), (np.int32, np.int32, np.float64, np.float64, np.int32))
    given = [None if a is None else np.ascontiguousarray(a, t) for a, t in given]
    at = [ctypes.c_void_p(None if a is None else a.ctypes.data) for a in (*given, dist, pred)]
    if _grow(*at[:4], len(dist), int(root), at[4], len(ends), ctypes.c_double(limit), *at[5:]):
        raise MemoryError("no room for a shortest-path tree")
    return (dist, pred) if paths else dist
