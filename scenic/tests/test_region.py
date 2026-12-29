"""The 12-area map (scenic.region): joining extracts at a state line, New York's
scores kept, other states read off its scale."""

import json
from types import SimpleNamespace

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely

from scenic import region
from scenic.graph import WayCollector, simplify

NY, PENN = shapely.box(-76, 42, -75, 43), shapely.box(-76, 41, -75, 42)  # the line is latitude 42


def ways(*rows):
    """rows: (way id, [(node id, lat), ...]), all on longitude -75.5."""
    c = WayCollector()
    for wid, nodes in rows:
        c.add(wid, {"highway": "secondary"}, [(n, -75.5, lat) for n, lat in nodes])
    return c.finish()


def test_a_road_over_the_line_is_there_once_and_joins_both_sides():
    ny = ways((1, [(10, 42.2), (11, 42.1)]),
              (2, [(11, 42.1), (12, 42.05), (13, 41.95)]),  # crosses the line
              (3, [(14, 41.9), (15, 41.8)]))                # in Pennsylvania: its own extract has it
    penn = ways((2, [(11, 42.1), (12, 42.05), (13, 41.95)]),
                (7, [(12, 42.05), (13, 41.95)]),            # a later split of way 2
                (5, [(13, 41.95), (14, 41.9)]),
                (3, [(14, 41.9), (15, 41.8)]),
                (6, [(17, 42.02), (18, 42.01)]))            # new in New York since its extract was made
    keep = region.select_ways([ny, penn], NY, PENN)
    assert keep[0].tolist() == [True, True, False]
    assert keep[1].tolist() == [False, False, True, True, False]
    g = simplify(region.join_ways([ny, penn], keep))
    ends = sorted(tuple(sorted((int(g.node_osm_id[a]), int(g.node_osm_id[b])))) for a, b in zip(g.u, g.v))
    assert ends == [(10, 11), (11, 13), (13, 14), (14, 15)]


def test_match_rows_pairs_repeated_rows_in_order():
    a = [np.array([5, 7, 5, 9]), np.array([1, 1, 1, 1])]
    b = [np.array([5, 5, 8, 7]), np.array([1, 1, 1, 2])]
    assert region.match_rows(a, b).tolist() == [0, -1, 1, -1]


def scores(raw, S, excluded=None):
    n = len(raw)
    return pa.table({"edge_idx": pa.array(np.arange(n), pa.int32()), "u": np.arange(n), "v": np.arange(n) + 1,
                     "way_id": np.arange(n), "smooth": pa.array(raw, pa.float32()), "S": pa.array(S, pa.float32()),
                     "excluded": np.zeros(n, bool) if excluded is None else np.asarray(excluded)})


def test_merge_keeps_new_york_and_scores_the_rest_on_its_scale(tmp_path, monkeypatch):
    monkeypatch.setattr(region, "AREAS", region.AREAS[:2])
    base, out = tmp_path / "ny", tmp_path / "all"
    for d in (base / "graph", base / "score", out / "graph", out / "score", out / "states/PA/graph",
              out / "states/PA/score"):
        d.mkdir(parents=True)
    raw, S = np.linspace(0.1, 0.5, 5), np.array([0.1, 0.3, 0.5, 0.7, 0.9])
    pq.write_table(scores(raw, S), base / "score/scores.parquet")
    pq.write_table(scores(raw, S).select(["u", "v", "way_id"]), base / "graph/edges.parquet")
    # joint network: New York's rows 4..0, one New York road that changed, three in Pennsylvania
    np.save(out / "states/owner.npy", np.array([0, 0, 0, 0, 0, 0, 1, 1, 1], np.int8))
    np.save(out / "states/base_row.npy", np.array([4, 3, 2, 1, 0, -1, -1, -1, -1]))
    pq.write_table(pa.table({c: np.arange(9) * 10 for c in ("u", "v", "way_id")}), out / "graph/edges.parquet")
    np.save(out / "states/PA/graph/rows.npy", np.array([4, 5, 6, 7, 8]))
    # Pennsylvania's own rank (S) is not used; its last road is unpaved
    pq.write_table(scores([0.9, 0.2, 0.3, 0.8, 0.4], [1, 0, 0.5, 1, 0], [False, False, False, False, True]),
                   out / "states/PA/score/scores.parquet")
    region.merge_scores(base, out, region.ny_scale(base))
    t = pq.read_table(out / "score/scores.parquet")
    assert np.allclose(t["S"].to_numpy(), [0.9, 0.7, 0.5, 0.3, 0.1, 0.3, 0.5, 0.9, 0.0], atol=1e-6)
    assert t["way_id"].to_pylist() == (np.arange(9) * 10).tolist()


def test_a_place_found_from_both_sides_is_kept_once():
    mc = {"town_spacing_m": 1000, "vista_spacing_m": 5000, "cluster_cross_m": 1000}
    rows = [  # state, m, type, x
        (0, 0.5, "water", 0.0), (1, 0.9, "water", 500.0),        # New York's stays, though the other is better
        (1, 0.6, "vista", 20000.0), (5, 0.8, "vista", 24000.0),  # the better of two others
        (1, 0.7, "town", 100.0),                                 # a town center never clashes with other stops
        (5, 0.5, "vista", 24100.0)]                              # the detector's own spacing, within a state
    state, m, kind, x = (np.array(c) for c in zip(*rows))
    keep = region.drop_repeats(state, m, kind.astype(object), x, np.zeros(len(x)), mc)
    assert keep.tolist() == [True, False, False, True, True, True]


def test_shops_in_two_extracts_count_once():
    from scenic.moments import merge_osm_features

    t = pa.table({"kind": pa.array(["storefront", "bridge"]).dictionary_encode(), "name": ["Cafe", None],
                  "lon": [-75.5, np.nan], "lat": [42.0, np.nan], "way_id": [-1, 7]})
    assert merge_osm_features([t, t]).num_rows == 2


def test_place_search_by_state():
    from scenic.places import PlaceIndex

    p = PlaceIndex([["Springfield", 42.1, -72.6, "city", "MA"], ["Springfield", 43.3, -72.5, "town", "VT"],
                    ["Lake Vermont", 42.2, -72.7, "town", "MA"], ["Lakewood", 43.4, -72.6, "town", "VT"]],
                   {"MA": "Massachusetts", "VT": "Vermont"})
    assert p.search("Lake Vermont")[0]["name"] == "Lake Vermont, MA"
    assert [r["name"] for r in p.search("springfield")] == ["Springfield, MA", "Springfield, VT"]
    for q in ("Springfield, VT", "springfield vermont", "Springfield, V.T.", "Springfield, VT, USA"):
        assert [r["name"] for r in p.search(q)] == ["Springfield, VT"], q


def test_server_uses_the_region_of_its_data(tmp_path):
    from scenic.web.server import ApiError, App, load_region

    (tmp_path / "graph").mkdir()
    assert load_region(tmp_path / "graph")["name"] == "New York State"
    r = {"name": "the Northeast", "states": {"NY": "New York"}, "bbox": [37.8, -80.6, 47.5, -66.9],
         "s_breaks": [0.2, 0.4, 0.6, 0.8], "s_grid": [0.0, 0.5, 1.0]}
    (tmp_path / "region.json").write_text(json.dumps(r))
    app = App(region=load_region(tmp_path / "graph"), geocoder=SimpleNamespace())
    boston = {"from": [42.36, -71.06]}
    assert app._point(boston, "from", app.region) == (42.36, -71.06)
    with pytest.raises(ApiError, match="outside New York State"):
        app._point(boston, "from")
    assert app.health()["region"] == "the Northeast"
