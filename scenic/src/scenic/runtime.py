"""Memory-mapped runtime files for `scenic serve` on a small machine
(docs/PI.md).

`Context.load` decodes four parquet files into arrays on the heap, then
builds the travel-time matrices and the waypoint index from them. That
costs the decoded arrays, the build-time temporaries the allocator keeps
afterwards, and a few seconds, once per process.

`build` does that work once and writes every array it produced as a plain
`.npy` file (and the edge attribute table as an uncompressed Arrow file).
`load` maps those files instead of reading them: nothing is copied, pages
come in from disk when a search first touches them, and the kernel can drop
them again under memory pressure because they are file-backed. The arrays
are byte-for-byte the ones `Context.load` builds, so routes are identical.

    scenic runtime build            # data/graph + data/score -> data/runtime
    scenic serve --runtime          # serve from data/runtime (rebuilt if stale)

The files are valid only for the data and code they were built from:
`manifest.json` records the size and SHA-256 of every source file, the score
weights and a hash of the code that derives the cached arrays. `load`
refuses a stale directory (`StaleRuntime`).
"""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import shutil
import tempfile
import time
from pathlib import Path

import numpy as np

FORMAT = 1
MANIFEST = "manifest.json"
EDGES_FILE = "edges.arrow"
SOURCES = (("graph", "nodes.npz"), ("graph", "edges.parquet"), ("graph", "edge_delays.parquet"),
           ("score", "scores.parquet"), ("score", "moments.parquet"))
OPTIONAL = {"graph/edge_delays.parquet", "score/moments.parquet"}  # as in scenic.setup_data

# RoadGraph / _Index attributes that are not plain arrays or scalars and are
# rebuilt or re-linked by `load`.
_GRAPH_SPECIAL = {"edges_table", "_kdtree", "_cache", "_rev_cache", "_twins"}
_INDEX_SPECIAL = {"g", "junction_tree", "_cols"}
# _Index arrays that are the graph's own arrays (never written twice).
_INDEX_ALIAS = {"off": "geom_off", "plon": "geom_lon", "plat": "geom_lat"}


class StaleRuntime(Exception):
    """The runtime directory is missing, incomplete, or was built from other
    data or other code."""


def default_dir() -> Path:
    from . import data_dir

    return data_dir() / "runtime"


# --------------------------------------------------------------------------
# What the files depend on


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _code_hash() -> str:
    """Hash of the source of everything that derives a cached array, so a
    change to that code makes old files stale without anyone remembering to
    bump FORMAT."""
    from . import route, search, waypoints

    parts = [inspect.getsource(route.RoadGraph.__init__), inspect.getsource(route.RoadGraph.load),
             inspect.getsource(route.RoadGraph._matrix), inspect.getsource(route.RoadGraph.rev_time_matrix),
             inspect.getsource(route.load_delay_time), inspect.getsource(search.Context.load),
             inspect.getsource(waypoints._Index.__init__), inspect.getsource(build), inspect.getsource(load)]
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def _source_paths(graph_dir: Path, score_dir: Path) -> dict[str, Path]:
    dirs = {"graph": Path(graph_dir), "score": Path(score_dir)}
    return {f"{d}/{name}": dirs[d] / name for d, name in SOURCES}


def _weights() -> dict:
    from .score import load_config

    return {k: float(v) for k, v in sorted(load_config()["combine"].items())}


def _dirs(graph_dir: Path | None, score_dir: Path | None, out_dir: Path | None) -> tuple[Path, Path, Path]:
    from . import data_dir

    return (Path(graph_dir or data_dir() / "graph"), Path(score_dir or data_dir() / "score"),
            Path(out_dir or default_dir()))


# --------------------------------------------------------------------------
# Build


def _split(obj, special: set[str], alias: dict[str, str] | None = None) -> tuple[dict, dict]:
    """(arrays, scalars) among an object's attributes."""
    arrays, scalars = {}, {}
    for k, v in vars(obj).items():
        if k in special or (alias and k in alias):
            continue
        if isinstance(v, np.ndarray):
            arrays[k] = v
        elif isinstance(v, (bool, int, float)) or v is None:
            scalars[k] = v.hex() if isinstance(v, float) else v
        else:
            raise TypeError(f"runtime files cannot store {type(obj).__name__}.{k} ({type(v).__name__}); "
                            "add it to the special attributes in scenic.runtime")
    return arrays, scalars


def build(graph_dir: Path | None = None, score_dir: Path | None = None, out_dir: Path | None = None,
          log=None) -> dict:
    """Write the runtime files for these data directories; returns the
    manifest. Loads the data the ordinary way, so it needs the memory
    `scenic serve` needs without `--runtime` (about 1 GB at peak on the
    statewide graph), once. The directory is replaced atomically."""
    import pyarrow as pa

    from .graph import edges_fingerprint
    from .search import Context
    from .waypoints import _index

    graph_dir, score_dir, out_dir = _dirs(graph_dir, score_dir, out_dir)
    say = log or (lambda *_: None)
    t0 = time.monotonic()
    sources = {}
    for key, p in _source_paths(graph_dir, score_dir).items():
        if not p.is_file():
            if key not in OPTIONAL:
                raise FileNotFoundError(f"{p.name} is missing; run `scenic setup` first")
            sources[key] = None
            continue
        sources[key] = {"bytes": p.stat().st_size, "sha256": _sha256(p)}
    ctx = Context.load(graph_dir, score_dir)
    g = ctx.g
    if g.geom_off is None or g.edges_table is None:
        raise ValueError("runtime files need the edge geometry and attribute table")
    m, sel, indptr = g._matrix(g.time_s)
    rev = g.rev_time_matrix()
    ix = _index(g)
    say(f"loaded and indexed in {time.monotonic() - t0:.1f} s")

    g_arrays, g_scalars = _split(g, _GRAPH_SPECIAL)
    ix_arrays, ix_scalars = _split(ix, _INDEX_SPECIAL, _INDEX_ALIAS)
    for k, target in _INDEX_ALIAS.items():
        if getattr(ix, k) is not getattr(g, target) and not np.shares_memory(getattr(ix, k), getattr(g, target)):
            raise ValueError(f"waypoint index array {k} is no longer the graph's {target}")
    arrays = {f"g.{k}": v for k, v in g_arrays.items()}
    arrays.update({f"ix.{k}": v for k, v in ix_arrays.items()})
    arrays.update({"csr.data": m.data, "csr.indices": m.indices, "csr.indptr": m.indptr, "csr.sel": sel,
                   "rev.data": rev.data, "rev.indices": rev.indices, "rev.indptr": rev.indptr,
                   "ctx.S": ctx.S})
    if indptr is not m.indptr and not np.array_equal(indptr, m.indptr):
        raise ValueError("travel-time matrix row pointers differ from the cached copy")
    if ctx.parts is not None:
        arrays["ctx.parts"] = ctx.parts

    out_dir.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=out_dir.name + ".", suffix=".part", dir=out_dir.parent))
    try:
        for name, a in arrays.items():
            np.save(tmp / f"{name}.npy", np.ascontiguousarray(a), allow_pickle=False)
        table = g.edges_table.combine_chunks()
        with pa.OSFile(str(tmp / EDGES_FILE), "wb") as sink:
            with pa.ipc.new_file(sink, table.schema) as writer:
                writer.write_table(table)
        manifest = {
            "format": FORMAT, "code": _code_hash(), "sources": sources, "weights": _weights(),
            "fingerprint": edges_fingerprint(g.edges_table),
            "graph": g_scalars, "index": ix_scalars, "has_parts": ctx.parts is not None,
            "matrix_shape": [int(m.shape[0]), int(m.shape[1])],
            "arrays": {name: {"dtype": str(a.dtype), "shape": list(a.shape)} for name, a in arrays.items()},
            "bytes": int(sum(p.stat().st_size for p in tmp.iterdir())),
        }
        (tmp / MANIFEST).write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
        old = None
        if out_dir.exists():
            old = out_dir.with_name(out_dir.name + ".old")
            if old.exists():
                shutil.rmtree(old)
            os.replace(out_dir, old)
        os.replace(tmp, out_dir)
        if old is not None:
            shutil.rmtree(old, ignore_errors=True)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    say(f"wrote {manifest['bytes'] / 1e6:.0f} MB to {out_dir} in {time.monotonic() - t0:.1f} s")
    return manifest


# --------------------------------------------------------------------------
# Freshness


def check(graph_dir: Path | None = None, score_dir: Path | None = None, out_dir: Path | None = None,
          hashes: bool = False) -> dict:
    """The manifest, if the runtime directory matches these data directories
    and this code; raises StaleRuntime saying why not. Compares file sizes,
    and SHA-256 too when `hashes` is true (about a second on the statewide
    data)."""
    graph_dir, score_dir, out_dir = _dirs(graph_dir, score_dir, out_dir)
    try:
        manifest = json.loads((out_dir / MANIFEST).read_text())
    except (OSError, ValueError) as exc:
        raise StaleRuntime("no runtime files yet") from exc
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
        raise StaleRuntime("runtime files have another format")
    if manifest.get("code") != _code_hash():
        raise StaleRuntime("runtime files were built by another version of the code")
    if manifest.get("weights") != _weights():
        raise StaleRuntime("score weights changed since the runtime files were built")
    for key, p in _source_paths(graph_dir, score_dir).items():
        if key not in manifest["sources"]:
            raise StaleRuntime("runtime files do not record their sources")
        want = manifest["sources"][key]
        if want is None:
            if p.is_file():
                raise StaleRuntime(f"{key} appeared since the runtime files were built")
            continue
        if not p.is_file() or p.stat().st_size != want["bytes"]:
            raise StaleRuntime(f"{key} changed since the runtime files were built")
        if hashes and _sha256(p) != want["sha256"]:
            raise StaleRuntime(f"{key} changed since the runtime files were built")
    for name, spec in manifest["arrays"].items():
        if not (out_dir / f"{name}.npy").is_file():
            raise StaleRuntime(f"runtime file {name}.npy is missing")
    if not (out_dir / EDGES_FILE).is_file():
        raise StaleRuntime(f"runtime file {EDGES_FILE} is missing")
    return manifest


def ensure(graph_dir: Path | None = None, score_dir: Path | None = None, out_dir: Path | None = None,
           log=None) -> Path:
    """The runtime directory, built first if it is missing or stale."""
    graph_dir, score_dir, out_dir = _dirs(graph_dir, score_dir, out_dir)
    try:
        check(graph_dir, score_dir, out_dir)
    except StaleRuntime as exc:
        (log or (lambda *_: None))(f"building runtime files ({exc})")
        build(graph_dir, score_dir, out_dir, log=log)
    return out_dir


# --------------------------------------------------------------------------
# Load


def _scalar(v):
    return float.fromhex(v) if isinstance(v, str) else v


def load(graph_dir: Path | None = None, score_dir: Path | None = None, out_dir: Path | None = None,
         cfg: dict | None = None):
    """A `Context` whose arrays are memory-mapped from the runtime directory
    (read-only). Only the two k-d trees and the moments are built in
    memory. Raises StaleRuntime if the directory does not match."""
    import pyarrow as pa
    from scipy.sparse import csr_matrix
    from scipy.spatial import cKDTree

    from . import waypoints
    from .moments import load_moments
    from .route import RoadGraph
    from .score import load_config
    from .search import Context, Moments

    graph_dir, score_dir, out_dir = _dirs(graph_dir, score_dir, out_dir)
    manifest = check(graph_dir, score_dir, out_dir)

    def arr(name: str) -> np.ndarray:
        spec = manifest["arrays"][name]
        a = np.load(out_dir / f"{name}.npy", mmap_mode="r", allow_pickle=False)
        if str(a.dtype) != spec["dtype"] or list(a.shape) != spec["shape"]:
            raise StaleRuntime(f"runtime file {name}.npy does not match its manifest entry")
        return a.view(np.ndarray)  # a plain read-only array over the mapping

    table = pa.ipc.open_file(pa.memory_map(str(out_dir / EDGES_FILE), "r")).read_all()

    g = RoadGraph.__new__(RoadGraph)
    for name in manifest["arrays"]:
        if name.startswith("g."):
            setattr(g, name[2:], arr(name))
    for k, v in manifest["graph"].items():
        setattr(g, k, _scalar(v))
    g.edges_table = table
    g._kdtree = cKDTree(g._project(g.node_lon[g._snap_nodes], g.node_lat[g._snap_nodes]))
    shape = tuple(manifest["matrix_shape"])
    indptr = arr("csr.indptr")
    m = csr_matrix((arr("csr.data"), arr("csr.indices"), indptr), shape=shape, copy=False)
    g._cache = (m, arr("csr.sel"), indptr)
    g._rev_cache = (m, csr_matrix((arr("rev.data"), arr("rev.indices"), arr("rev.indptr")), shape=shape, copy=False))

    ix = waypoints._Index.__new__(waypoints._Index)
    ix.g = g
    for name in manifest["arrays"]:
        if name.startswith("ix."):
            setattr(ix, name[3:], arr(name))
    for k, v in manifest["index"].items():
        setattr(ix, k, _scalar(v))
    for k, target in _INDEX_ALIAS.items():
        setattr(ix, k, getattr(g, target))
    jn = np.flatnonzero(ix.junction)
    ix.junction_tree = cKDTree(ix.xy(g.node_lon[jn], g.node_lat[jn])) if len(jn) else None
    names = set(table.column_names)
    ix._cols = {c: table.column(c) for c in ("name", "ref", "highway") if c in names}
    waypoints._INDEX[g] = ix

    if manifest["sources"]["score/moments.parquet"] is not None:
        mt = load_moments(score_dir / "moments.parquet", manifest["fingerprint"])
        mom = Moments.from_table(mt, g.n_edges)
        del mt
    else:
        mom = Moments.empty(g.n_edges)
    pa.default_memory_pool().release_unused()
    return Context(g=g, S=arr("ctx.S"), moments=mom, cfg=cfg if cfg is not None else load_config()["route"],
                   parts=arr("ctx.parts") if manifest["has_parts"] else None)
