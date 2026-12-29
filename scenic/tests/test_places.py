"""Local place index (scenic.places)."""

import json

import pytest

from scenic.places import PlaceIndex, build_from_pbf, fold

PLACES = [["Auburn", 42.9317, -76.5661, "city"], ["Auburn Heights", 42.95, -76.6, "hamlet"],
          ["Mount Auburn", 43.2, -75.1, "locality"], ["Saint-Rémy", 41.9, -74.0, "hamlet"],
          ["Watkins Glen", 42.3806, -76.8733, "village"], ["Glen", 42.9, -74.35, "town"],
          ["Glens Falls", 43.3095, -73.6440, "city"]]


def test_fold_drops_accents_case_and_punctuation():
    assert fold("  Saint-Rémy ") == "saint remy" and fold("Glens Falls, NY") == "glens falls ny"


def test_search_ranks_exact_then_prefix_then_word_then_inside():
    ix = PlaceIndex(PLACES)
    assert [r["name"] for r in ix.search("auburn")] == ["Auburn", "Auburn Heights", "Mount Auburn"]
    assert [r["name"] for r in ix.search("glen")] == ["Glen", "Glens Falls", "Watkins Glen"]
    assert ix.search("saint remy")[0] == {"name": "Saint-Rémy", "lat": 41.9, "lon": -74.0, "type": "hamlet"}
    assert ix.search("zzz") == [] and ix.search("  ") == []
    assert len(ix.search("a", limit=2)) == 2


def test_search_understands_a_state_and_short_forms():
    ix = PlaceIndex(PLACES + [["Mount Kisco", 41.2, -73.73, "town"], ["New York", 40.7, -74.0, "city"],
                              ["East Aurora", 42.77, -78.61, "village"]])
    for q in ("Auburn, NY", "auburn ny", "Auburn N.Y.", "Auburn, New York", "Auburn, N.Y., USA"):
        assert ix.search(q)[0]["name"] == "Auburn", q
    assert ix.search("Mt. Kisco")[0]["name"] == "Mount Kisco" and ix.search("St Remy")[0]["name"] == "Saint-Rémy"
    assert ix.search("New York")[0]["name"] == ix.search("New York, NY")[0]["name"] == "New York"
    assert ix.search("East New York") == []  # not everything that starts with "East"


def test_load_rejects_malformed_files(tmp_path):
    p = tmp_path / "places.json"
    p.write_text(json.dumps({"places": PLACES}))
    assert len(PlaceIndex.load(p).places) == len(PLACES)
    for bad in ([], {"places": "x"}, {"places": [["A", 100.0, 0.0, "city"]]}, {"places": [["", 1.0, 1.0, "city"]]},
                {"places": [[1, 2]]}):
        p.write_text(json.dumps(bad))
        with pytest.raises(ValueError):
            PlaceIndex.load(p)


def test_build_from_an_osm_file_keeps_named_places_in_the_box(tmp_path):
    pytest.importorskip("osmium")
    src = tmp_path / "toy.opl"
    src.write_text(
        "n1 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=city,name=Auburn x-76.5661 y42.9317\n"
        "n2 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=village,name=Watkins%20%Glen x-76.8733 y42.3806\n"
        "n3 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=city,name=Toronto x-79.38 y43.65\n"  # inside the box
        "n4 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=city,name=Boston x-71.06 y42.36\n"  # outside
        "n5 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=farm,name=Some%20%Farm x-76.6 y42.9\n"  # not a kept kind
        "n6 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tplace=hamlet x-76.7 y42.9\n"  # no name
        "n7 v1 dV c1 t2020-01-01T00:00:00Z i1 uu Tamenity=cafe,name=Cafe x-76.7 y42.9\n")
    out = tmp_path / "out" / "places.json"
    r = build_from_pbf(src, out)
    data = json.loads(out.read_text())
    assert r["places"] == 3 and "OpenStreetMap" in data["attribution"]
    assert [p[0] for p in data["places"]] == ["Auburn", "Toronto", "Watkins Glen"]
    assert PlaceIndex.load(out).search("watkins")[0]["type"] == "village"
