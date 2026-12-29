"""A local place index for the public server (docs/PI.md): settlement names
from the OSM extract, so place search needs no outside service.

    scenic places build            # data/raw/new-york-latest.osm.pbf -> data/places/places.json
    scenic serve --public --geocoder local

`places.json` is {"places": [[name, lat, lon, type], ...]} with OSM `place`
nodes of the kinds in PLACE_RANK inside the New York box. On the 12-area map
(scenic.region) each entry also has its state's code, which the answer shows and
a search may end with ("Springfield, MA"). `PlaceIndex.search`
answers like the Nominatim geocoder: [{name, lat, lon, type}], best first.
It knows towns, villages, hamlets and city districts, not street addresses.
"""

from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

# OSM place values kept, most important first (ties in a search go to the larger kind).
PLACE_RANK = ("city", "town", "village", "borough", "suburb", "hamlet", "neighbourhood", "locality", "island")
MAX_PLACES = 120_000
MAX_NAME = 120


def default_path() -> Path:
    from . import data_dir

    return data_dir() / "places" / "places.json"


_SHORT = {"st": "saint", "mt": "mount", "ft": "fort"}
_STATE_TAIL = re.compile(r"(?:,\s*(?:new york(?: state)?|n\.?y\.?)|\s+n\.?y\.?)(?:[,\s]+(?:usa|us|united states))?\s*$", re.IGNORECASE)


def fold(text: str) -> str:
    """Lower case, no accents, punctuation as spaces, short forms written out:
    'Saint-Rémy' -> 'saint remy', 'Mt. Kisco' -> 'mount kisco', 'D.C.' -> 'dc'."""
    t = unicodedata.normalize("NFKD", text)
    t = "".join(c for c in t if not unicodedata.combining(c)).casefold()
    t = re.sub(r"\b([a-z])\.(?=[a-z]\b)", r"\1", t)
    return " ".join(_SHORT.get(w, w) for w in re.sub(r"[^a-z0-9]+", " ", t).split())


class PlaceIndex:
    def __init__(self, places: list, states: dict[str, str] | None = None):
        """`states` gives the codes in the entries their full names."""
        self.places = []
        tails = {t: code for code, name in (states or {}).items() for t in (fold(code), fold(name))}
        self._state = re.compile(r"^(.+) (" + "|".join(sorted(map(re.escape, tails), key=len, reverse=True))
                                 + r")(?: (?:usa|us|united states))?$") if tails else None
        self._tails = tails
        for p in places[:MAX_PLACES]:
            name, lat, lon, kind, *state = p
            state = state[0] if state else ""
            if not (isinstance(name, str) and 0 < len(name) <= MAX_NAME and isinstance(kind, str)
                    and isinstance(state, str) and len(state) <= 2):
                raise ValueError("places file has a malformed entry")
            lat, lon = float(lat), float(lon)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError("places file has a point outside the globe")
            rank = PLACE_RANK.index(kind) if kind in PLACE_RANK else len(PLACE_RANK)
            self.places.append((fold(name), name, round(lat, 5), round(lon, 5), kind, rank, state))

    @classmethod
    def load(cls, path: Path | None = None) -> "PlaceIndex":
        data = json.loads(Path(path or default_path()).read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("places"), list):
            raise ValueError("places file must be {\"places\": [[name, lat, lon, type], ...]}")
        return cls(data["places"], data.get("states"))

    def search(self, q: str, limit: int = 5) -> list[dict]:
        """Places whose name is the query (best), starts with it, has a word
        starting with it, or contains it; larger kinds first within each.
        A state after the name is dropped if it finds nothing ("Rochester, NY")."""
        if self._state is not None:
            key = fold(q)
            m = None if any(p[0] == key for p in self.places) else self._state.match(key)  # West New York is in NJ
            return (m and self._search(m[1], limit, self._tails[m[2]])) or self._search(key, limit)
        return self._search(fold(q), limit) or self._search(fold(_STATE_TAIL.sub("", q)), limit)

    def _search(self, key: str, limit: int, state: str | None = None) -> list[dict]:
        if not key:
            return []
        hits = []
        for folded, name, lat, lon, kind, rank, st in self.places:
            if state is not None and st != state:
                continue
            if folded == key:
                tier = 0
            elif folded.startswith(key):
                tier = 1
            elif f" {key}" in folded:
                tier = 2
            elif key in folded:
                tier = 3
            else:
                continue
            hits.append((tier, rank, len(folded), name, lat, lon, kind, st))
        hits.sort()
        return [{"name": f"{name}, {st}" if st else name, "lat": lat, "lon": lon, "type": kind}
                for _, _, _, name, lat, lon, kind, st in hits[:limit]]


def build_from_pbf(pbf: Path | None = None, out: Path | None = None, bbox=None) -> dict:
    """Write places.json from the `place` nodes of an OSM extract (.osm.pbf,
    or any format osmium reads). Needs the data-building dependencies
    (osmium). `bbox` is (south, west, north, east), default New York State."""
    from . import data_dir
    from .web.server import NY_BBOX

    pbf = Path(pbf or data_dir() / "raw" / "new-york-latest.osm.pbf")
    s, w, n, e = bbox or NY_BBOX
    return _write(_read(pbf, lambda lat, lon: s <= lat <= n and w <= lon <= e), out)


def build_from_extracts(parts: list, out: Path, states: dict[str, str]) -> dict:
    """places.json of several states: `parts` holds (state code, extract, its
    WGS84 polygon); a place counts for the state it lies in."""
    import shapely

    places = []
    for code, pbf, polygon in parts:
        shapely.prepare(polygon)
        places += [[*p, code] for p in _read(pbf, lambda lat, lon: shapely.contains_xy(polygon, lon, lat))]
    return _write(places, out, states)


def _read(pbf: Path, wanted) -> list:
    import osmium
    from osmium.filter import KeyFilter

    seen, places = set(), []
    for o in osmium.FileProcessor(str(pbf), osmium.osm.NODE).with_filter(KeyFilter("place")):
        kind, name = o.tags.get("place"), o.tags.get("name")
        if kind not in PLACE_RANK or not name or len(name) > MAX_NAME or not o.location.valid():
            continue
        lat, lon = round(o.location.lat, 5), round(o.location.lon, 5)
        if not wanted(lat, lon) or (name, lat, lon) in seen:
            continue
        seen.add((name, lat, lon))
        places.append([name, lat, lon, kind])
    return places


def _write(places: list, out: Path | None, states: dict[str, str] | None = None) -> dict:
    out = Path(out or default_path())
    places.sort(key=lambda p: (PLACE_RANK.index(p[3]), p[0], p[1], p[2]))
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".part")
    tmp.write_text(json.dumps({"attribution": "(c) OpenStreetMap contributors, ODbL 1.0",
                               **({"states": states} if states else {}), "places": places},
                              ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(out)
    return {"places": len(places), "bytes": out.stat().st_size, "path": str(out)}
