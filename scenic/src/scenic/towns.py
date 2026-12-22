"""Town centers (docs/SCORE_SPEC.md "Town centers"): the main street of a
village, town or small city, as a moment of type "town".

A center is the best stretch of main-class road near an OSM place node,
judged by the storefronts on that road, how solidly built up it is and how
dense its side streets are. Strips and downtowns inside a large built-up
area are marked down, because the point is a town you arrive at.

Unlike other moments a town is credited only when a route drives along its
main street (`Moments.town_of_edge`), not when it crosses it or passes near.
"""

from __future__ import annotations

import numpy as np

# streets that can be a main street, and the weight each class gets when two compete
TOWN_STREETS = {"trunk": 1.0, "primary": 1.0, "secondary": 1.0, "tertiary": 0.9, "unclassified": 0.8}
MAIN_NAME = 1.15  # ... and the edge of one that is called Main Street
TOWN_PLACES = ("city", "town", "village", "hamlet")

AMENITIES = frozenset((
    "restaurant", "cafe", "bar", "pub", "ice_cream", "fast_food", "bank", "pharmacy", "library", "townhall",
    "courthouse", "theatre", "cinema", "arts_centre", "community_centre", "post_office", "place_of_worship"))
# roadside retail that says nothing about a walkable main street
ROADSIDE_SHOPS = frozenset((
    "car", "car_repair", "car_parts", "tyres", "motorcycle", "boat", "trailer", "gas", "convenience", "supermarket",
    "department_store", "storage_rental", "vacant"))


def is_storefront(tags) -> bool:
    """A shop, eating place or civic building typical of a main street."""
    shop = tags.get("shop")
    return (tags.get("amenity") in AMENITIES or bool(shop and shop not in ROADSIDE_SHOPS)
            or tags.get("tourism") in ("museum", "gallery") or bool(tags.get("craft")))


def street_weight(highway, name) -> np.ndarray:
    """Weight per edge when streets compete to be the main one, 0 for roads
    that cannot be."""
    return np.asarray([TOWN_STREETS.get(h, 0.0) * (MAIN_NAME if n and "main" in n.lower().split() else 1.0)
                       for h, n in zip(highway, name)])


def town_value(shops, built, junctions, wide, hamlet, mc: dict) -> np.ndarray:
    """m of a center from its storefront count, solidly built share, side
    streets per km2 and the developed share of the wide area around it, which
    must be lower for a hamlet (many suburbs are mapped as hamlets). 0 below
    town_min_score or town_min_shops."""
    w_shop, w_built, w_junction = mc["town_weights"]
    lo, hi = np.where(np.asarray(hamlet)[None, :], np.reshape(mc["town_wide_dev_hamlet"], (2, 1)),
                      np.reshape(mc["town_wide_dev"], (2, 1)))
    m = (w_shop * np.minimum(1.0, np.asarray(shops) / mc["town_shops_full"]) + w_built * np.asarray(built)
         + w_junction * np.minimum(1.0, np.asarray(junctions) / mc["town_junctions_full_km2"]))
    m = m * np.clip((hi - np.asarray(wide)) / (hi - lo), 0.0, 1.0)
    return np.where((m >= mc["town_min_score"]) & (np.asarray(shops) >= mc["town_min_shops"]), m, 0.0)


def built_shares(rasters_dir, g30, mc: dict):
    """(share of NLCD medium and high intensity cells in a small window,
    share of low to high intensity cells in the land of a wide one), as
    rasters."""
    from scipy import ndimage

    from .rasters import read_tif

    nlcd = read_tif(rasters_dir / "nlcd30.tif")

    def share(mask, metres):
        return ndimage.uniform_filter(mask.astype(np.float32), max(1, int(round(metres / g30.res))), mode="constant")

    wide = mc["town_wide_window_m"]
    land = share(~np.isin(nlcd, (0, 11, 250)), wide)  # not open water or no data
    return (share(np.isin(nlcd, (23, 24)), mc["town_built_window_m"]),
            share(np.isin(nlcd, (22, 23, 24)), wide) / np.maximum(land, 0.05))


def find_towns(px, py, pe, key, weight, shop_xy, places, junctions_at, built_at, wide_at, mc: dict) -> list[dict]:
    """Town centers, best first.

    px, py, pe: sample points of the candidate streets and their edge ids
    (ascending); key, weight: road key and street_weight per edge; shop_xy: storefront points; places: (name, x, y, is a hamlet) per
    place node; the three callables return the junction density and the two
    built-up shares at points.

    Each row has name, m, edge (the center's edge) and members (the edges of
    the same road mostly within town_half_m of the center)."""
    from scipy.spatial import cKDTree

    from .moments import thin_heads

    pts = np.column_stack([px, py])
    shop_xy = np.asarray(shop_xy, dtype=np.float64).reshape(-1, 2)
    if not len(pts) or not len(places) or not len(shop_xy):
        return []
    tree = cKDTree(pts)
    # a storefront sits on the nearest candidate street
    d, i = tree.query(shop_xy, distance_upper_bound=mc["town_shop_snap_m"], workers=-1)
    at = i[np.isfinite(d)]
    if not len(at):
        return []
    shop_pts, shop_key = pts[at], key[pe[at]]
    shop_tree = cKDTree(shop_pts)

    reach, radius = mc["town_search_m"], mc["town_shop_radius_m"]
    spot, shops, names, hamlets = [], [], [], []
    for name, x, y, hamlet in places:
        c = np.asarray(shop_tree.query_ball_point((x, y), reach + radius), dtype=np.int64)
        q = np.asarray(tree.query_ball_point((x, y), reach), dtype=np.int64)
        if len(c) < mc["town_min_shops"] or not len(q):
            continue
        near = np.hypot(pts[q, 0][:, None] - shop_pts[c, 0], pts[q, 1][:, None] - shop_pts[c, 1]) <= radius
        n = (near & (key[pe[q]][:, None] == shop_key[c])).sum(axis=1)
        away = np.hypot(pts[q, 0] - x, pts[q, 1] - y) / reach
        pick = (np.minimum(1.0, n / mc["town_shops_full"]) + built_at(pts[q, 0], pts[q, 1])) * (1.0 - 0.4 * away)
        pick *= weight[pe[q]]
        j = int(np.argmax(pick))
        spot.append(int(q[j]))
        shops.append(int(n[j]))
        names.append(name)
        hamlets.append(hamlet)
    if not spot:
        return []
    sx, sy = pts[spot, 0], pts[spot, 1]
    m = town_value(shops, built_at(sx, sy), junctions_at(sx, sy), wide_at(sx, sy), hamlets, mc)
    ok = np.flatnonzero(m > 0)
    ok = ok[thin_heads(m[ok], sx[ok], sy[ok], mc["town_spacing_m"])]  # a tie goes to the earlier place
    out = []
    for j in ok[np.argsort(-m[ok], kind="stable")]:
        e = int(pe[spot[j]])
        near = np.asarray(tree.query_ball_point(pts[spot[j]], mc["town_half_m"]), dtype=np.int64)
        ids, inside = np.unique(pe[near[key[pe[near]] == key[e]]], return_counts=True)
        total = np.searchsorted(pe, ids, side="right") - np.searchsorted(pe, ids)
        out.append({"name": names[j], "m": float(m[j]), "edge": e,
                    "members": ids[(inside * 2 >= total) | (ids == e)].tolist()})
    return out
