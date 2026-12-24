"""Memory-mapped runtime files (scenic.runtime): same arrays, same routes."""

import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from scenic import cli, runtime
from scenic.route import RoadGraph
from scenic.search import Context, search
from scenic.waypoints import _Index, _index, split_waypoints
from scenic.web import server as web

A, B = (43.0, -77.0), (43.0, -76.88)


def write_ladder(root):
    """The ladder of test_web.py on disk: a fast bottom road 0-1-2-3-4 and a
    scenic top road 0-5-6-7-4, with shaped geometry, names and the four
    score signals."""
    gdir, sdir = root / "graph", root / "score"
    gdir.mkdir(parents=True)
    sdir.mkdir(parents=True)
    lon = np.array([-77.00, -76.97, -76.94, -76.91, -76.88, -76.97, -76.94, -76.91])
    lat = np.array([43.00, 43.00, 43.00, 43.00, 43.00, 43.03, 43.03, 43.03])
    u = [0, 1, 2, 3, 0, 5, 6, 7]
    v = [1, 2, 3, 4, 5, 6, 7, 4]
    np.savez(gdir / "nodes.npz", lon=lon, lat=lat, lcc=np.ones(8, bool))
    glon = [[lon[a], (lon[a] + lon[b]) / 2, lon[b]] for a, b in zip(u, v)]
    glat = [[lat[a], (lat[a] + lat[b]) / 2 + 0.001, lat[b]] for a, b in zip(u, v)]
    way = list(range(100, 108))
    edges = pa.table({
        "u": pa.array(u, type=pa.int64()), "v": pa.array(v, type=pa.int64()),
        "way_id": pa.array(way, type=pa.int64()),
        "name": pa.array(["Low Road"] * 4 + ["Ridge Road"] * 4).dictionary_encode(),
        "ref": pa.array(["NY 1"] * 4 + [None] * 4).dictionary_encode(),
        "highway": pa.array(["primary"] * 4 + ["secondary"] * 4).dictionary_encode(),
        "oneway": pa.array([False] * 8),
        "time_s": pa.array([60.0, 60.0, 60.0, 60.0, 30.0, 120.0, 120.0, 30.0]),
        "length_m": pa.array([2500.0] * 8),
        "lon": pa.array(glon, type=pa.list_(pa.float64())),
        "lat": pa.array(glat, type=pa.list_(pa.float64())),
    })
    scores = pa.table({
        "u": edges.column("u"), "v": edges.column("v"), "way_id": edges.column("way_id"),
        "S": pa.array([0.2] * 4 + [0.9] * 4),
        "W": pa.array([0.0] * 4 + [0.8] * 4, type=pa.float32()),
        "H": pa.array([0.1] * 8, type=pa.float32()), "V": pa.array([0.1] * 8, type=pa.float32()),
        "L": pa.array([0.2] * 8, type=pa.float32()),
    })
    pq.write_table(edges, gdir / "edges.parquet")
    pq.write_table(scores, sdir / "scores.parquet")
    return gdir, sdir


@pytest.fixture
def data(tmp_path):
    gdir, sdir = write_ladder(tmp_path)
    return gdir, sdir, tmp_path / "runtime"


def picks(res):
    return {k: (v.edges.tolist(), v.route.time_s, v.route.geometry, v.score) for k, v in res.picks.items()}


def test_loaded_context_has_the_same_attributes_and_arrays(data):
    gdir, sdir, out = data
    manifest = runtime.build(gdir, sdir, out)
    assert manifest["format"] == runtime.FORMAT and (out / "manifest.json").is_file()
    ref = Context.load(gdir, sdir)
    ref.g._matrix(ref.g.time_s)
    ref.g.rev_time_matrix()
    ref_ix = _index(ref.g)
    ctx = runtime.load(gdir, sdir, out)
    ix = _index(ctx.g)
    # every attribute __init__ sets exists on the loaded objects (a new one must be added to runtime.py)
    assert set(vars(ctx.g)) == set(vars(ref.g))
    assert set(vars(ix)) == set(vars(ref_ix))
    assert isinstance(ctx.g, RoadGraph) and isinstance(ix, _Index) and ix.g is ctx.g
    for obj, want in ((ctx.g, ref.g), (ix, ref_ix)):
        for k, v in vars(want).items():
            if isinstance(v, np.ndarray):
                got = getattr(obj, k)
                assert got.dtype == v.dtype and np.array_equal(got, v), k
            elif isinstance(v, (int, float, bool)):
                assert getattr(obj, k) == v, k
    assert np.array_equal(ctx.S, ref.S) and np.array_equal(ctx.parts, ref.parts)
    for k in (0, 1):
        assert (ctx.g._cache[0] != ref.g._cache[0]).nnz == 0
        assert (ctx.g._rev_cache[1] != ref.g._rev_cache[1]).nnz == 0
    assert np.array_equal(ctx.g._cache[1], ref.g._cache[1])
    assert ctx.g.edges_table.equals(ref.g.edges_table.combine_chunks())


def test_loaded_arrays_are_read_only_maps_of_the_files(data):
    gdir, sdir, out = data
    runtime.build(gdir, sdir, out)
    ctx = runtime.load(gdir, sdir, out)
    for a in (ctx.g.geom_lon, ctx.g.time_s, ctx.g.arc_edge, ctx.S, ctx.g._cache[0].data, _index(ctx.g).proj_len):
        assert not a.flags.writeable
        assert isinstance(a.base, np.memmap) or isinstance(getattr(a.base, "base", None), np.memmap)
    with pytest.raises(ValueError):
        ctx.S[0] = 1.0


def test_routes_and_waypoints_are_identical(data):
    gdir, sdir, out = data
    runtime.build(gdir, sdir, out)
    ref = Context.load(gdir, sdir)
    ctx = runtime.load(gdir, sdir, out)
    r0, r1 = search(ref, A, B), search(ctx, A, B)
    assert picks(r0) == picks(r1) and r0.t0 == r1.t0 and r0.s_fast == r1.s_fast
    assert r0.fastest.edges.tolist() == r1.fastest.edges.tolist()
    e = r0.picks[max(r0.picks)].edges
    w0 = split_waypoints(ref.g, edge_path=e, scenic=ref.S, s_fast=r0.s_fast)
    w1 = split_waypoints(ctx.g, edge_path=e, scenic=ctx.S, s_fast=r1.s_fast)
    assert w0[0].url == w1[0].url and [p.url for p in w0[2]] == [p.url for p in w1[2]]
    # the web payload too (road names come from the mapped Arrow table)
    p0 = web.App(ctx=ref, geocoder=object()).route({"from": list(A), "to": list(B)})
    p1 = web.App(ctx=ctx, geocoder=object()).route({"from": list(A), "to": list(B)})
    for p in (p0, p1):
        for k in ("id", "search_s", "seconds"):
            p.pop(k)
    assert p0 == p1 and p1["routes"][0]["roads"]


def test_stale_files_are_refused_and_rebuilt(data, monkeypatch):
    gdir, sdir, out = data
    with pytest.raises(runtime.StaleRuntime, match="no runtime files"):
        runtime.load(gdir, sdir, out)
    runtime.build(gdir, sdir, out)
    assert runtime.check(gdir, sdir, out, hashes=True)["format"] == runtime.FORMAT

    # the scores change (same size): only the hash check sees it; a size change is seen at once
    t = pq.read_table(sdir / "scores.parquet")
    size = (sdir / "scores.parquet").stat().st_size
    pq.write_table(t.set_column(t.schema.get_field_index("S"), "S", pa.array([0.3] * 4 + [0.9] * 4)),
                   sdir / "scores.parquet")
    if (sdir / "scores.parquet").stat().st_size == size:
        with pytest.raises(runtime.StaleRuntime, match="score/scores.parquet"):
            runtime.check(gdir, sdir, out, hashes=True)
    pq.write_table(pa.concat_tables([t.slice(0, 8)]).append_column("extra", pa.array([0] * 8)),
                   sdir / "scores.parquet")
    with pytest.raises(runtime.StaleRuntime, match="score/scores.parquet"):
        runtime.load(gdir, sdir, out)
    assert runtime.ensure(gdir, sdir, out) == out  # rebuilt
    runtime.load(gdir, sdir, out)

    # other code, another format, a missing file
    monkeypatch.setattr(runtime, "_code_hash", lambda: "other")
    with pytest.raises(runtime.StaleRuntime, match="another version of the code"):
        runtime.load(gdir, sdir, out)
    monkeypatch.undo()
    (out / "csr.data.npy").unlink()
    with pytest.raises(runtime.StaleRuntime, match="csr.data.npy is missing"):
        runtime.load(gdir, sdir, out)
    runtime.build(gdir, sdir, out)
    m = json.loads((out / "manifest.json").read_text())
    m["format"] = 0
    (out / "manifest.json").write_text(json.dumps(m))
    with pytest.raises(runtime.StaleRuntime, match="another format"):
        runtime.load(gdir, sdir, out)


def test_manifest_holds_no_local_paths(data):
    gdir, sdir, out = data
    runtime.build(gdir, sdir, out)
    text = (out / "manifest.json").read_text()
    assert str(gdir.parent) not in text and "/" + gdir.parent.name not in text


def test_cli_build_check_and_serve_loader(data, capsys):
    gdir, sdir, out = data
    args = ["--graph", str(gdir), "--score", str(sdir), "--out", str(out)]
    assert cli.main(["runtime", "check", *args]) == 1
    assert "stale" in capsys.readouterr().out
    assert cli.main(["runtime", "build", *args]) == 0
    assert cli.main(["runtime", "check", *args]) == 0
    # `scenic serve --runtime DIR` loads through the same files; without it, as before
    app = web.App(loader=web.context_loader(gdir, sdir, out))
    app.load()
    assert app.status == "ready" and not app.ctx.S.flags.writeable
    plain = web.App(loader=web.context_loader(gdir, sdir))
    plain.load()
    assert plain.status == "ready" and plain.ctx.S.flags.writeable
