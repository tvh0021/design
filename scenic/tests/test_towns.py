"""Town centers: which street is picked, and what is too thin or too urban."""

import numpy as np

from scenic.score import load_config
from scenic.towns import find_towns, is_storefront

MC = load_config()["moments"]


def find(shop_xy, wide=0.2, built=0.6, hamlet=False):
    """Main street (road key 1, edges 0-9 of 200 m) along y = 0 and a bypass
    (key 2, edges 10-19) along y = 400, with a place node between them."""
    x = np.arange(0.0, 2000.0, 25.0) + 12.5
    px, py = np.tile(x, 2), np.repeat([0.0, 400.0], len(x))
    pe = np.concatenate([(x // 200).astype(int), 10 + (x // 200).astype(int)])
    const = lambda v: lambda x, y: np.full(len(x), v)  # noqa: E731
    return find_towns(px, py, pe, np.repeat([1, 2], 10), np.ones(20), shop_xy, [("Toyville", 1000.0, 250.0, hamlet)],
                      const(60.0), const(built), const(wide), MC)


def test_center_is_the_shopping_stretch_of_one_road():
    shops = [(900.0 + 20 * k, 15.0) for k in range(10)]
    (town,) = find(shops)
    assert town["name"] == "Toyville" and 0.42 < town["m"] <= 1
    assert town["edge"] in town["members"]
    assert set(town["members"]) <= set(range(10)) and 2 <= len(town["members"]) <= 4  # main street only, ~600 m
    assert find(shops, wide=0.9) == []  # a block of a big city
    assert find(shops) and find(shops, wide=0.35, hamlet=True) == []  # a suburb mapped as a hamlet
    assert find(shops[:1]) == []  # one shop is not a town center


def test_storefront_tags():
    assert is_storefront({"shop": "books"}) and is_storefront({"amenity": "cafe"})
    assert not is_storefront({"shop": "car_repair"}) and not is_storefront({"amenity": "parking"})
