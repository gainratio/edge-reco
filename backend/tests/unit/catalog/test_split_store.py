"""How a shop's own product list is cut into the files a browser opens one at a time."""

from __future__ import annotations

import sqlite3
from collections import Counter
from contextlib import closing
from typing import Final

import numpy as np
import pytest
from numpy.typing import NDArray

from edgereco.catalog.browser_limits import WHAT_FITS, ListTooLargeError
from edgereco.catalog.models import Product
from edgereco.catalog.sharded_bundle import IVF_CENTROIDS_NAME, build_shard_sqlite, shard_relpath
from edgereco.catalog.split_store import (
    IndexedList,
    Rows,
    shard_files,
    shipped_ids,
    split,
)
from edgereco.catalog.sqlite_bundle import product_row

#: One more than a single file holds.
_LONG: Final = 16_701
_DIM: Final = 8


def _product(
    number: int, category: str = "Kitchen", popularity: float = 0.0, freshness: float = 0.0
) -> Product:
    return Product(
        id=f"P{number}",
        title=f"Mug {number}",
        category=category,
        popularity_score=popularity,
        freshness_score=freshness,
    )


def _pointing(axes: list[int]) -> NDArray[np.float32]:
    """A unit vector along each axis given. Products on one axis mean the same."""
    return np.eye(_DIM, dtype=np.float32)[axes]


def _alike(products: list[Product]) -> IndexedList:
    return IndexedList(products, _pointing([0] * len(products)))


def test_a_list_that_fits_one_file_stays_in_one_file() -> None:
    (only,) = split(_alike([_product(number) for number in range(_LONG - 1)]))
    assert only.tolist() == list(range(_LONG - 1))


def test_a_longer_list_is_cut_into_even_files_that_hold_every_product_once() -> None:
    parts = split(_alike([_product(number) for number in range(2 * _LONG)]))
    assert [len(rows) for rows in parts] == [60, 16_671, 16_671]
    assert sorted(np.concatenate(parts)) == list(range(2 * _LONG))


def test_the_first_file_holds_the_60_most_popular_products_of_every_department() -> None:
    products = [
        _product(number, ("Kitchen", "Garden")[number % 2], number / _LONG, number / _LONG)
        for number in range(_LONG)
    ]
    first, *_ = split(_alike(products))
    assert first.tolist() == list(range(_LONG - 120, _LONG))


def test_the_first_file_holds_the_60_newest_products_too() -> None:
    """New products are rarely popular yet, and the page has a row for them."""
    products = [
        _product(number, popularity=number / _LONG, freshness=-number) for number in range(_LONG)
    ]
    first, *_ = split(_alike(products))
    assert first.tolist() == [*range(60), *range(_LONG - 60, _LONG)]


def test_a_store_with_very_many_departments_shows_some_of_each_first() -> None:
    products = [
        _product(number, f"Shelf {number % 3_000}", freshness=number) for number in range(30_000)
    ]
    first, *_ = split(_alike(products))
    shown = Counter(products[row].category for row in first)
    assert len(first) == 16_700
    assert len(shown) == 3_000
    assert set(shown.values()) <= {5, 6, 7}


def test_products_that_mean_the_same_end_up_in_one_file() -> None:
    """Six kinds of product, mixed in the list. A search for one kind needs one file."""
    kinds = [number % 6 for number in range(6 * 8_360)]
    products = [_product(number) for number in range(len(kinds))]
    _, *searched = split(IndexedList(products, _pointing(kinds)))
    files_with = Counter(kind for rows in searched for kind in {kinds[row] for row in rows})
    assert len(searched) == 3
    assert files_with == dict.fromkeys(range(6), 1)


def test_a_list_too_long_for_a_browser_is_refused_with_the_reason() -> None:
    """Ids name a file with two digits, so a browser finds products in 100 files at most."""
    products = [_product(0)] * (99 * 16_700 + 1)
    with pytest.raises(ListTooLargeError, match=f"1,653,301 products are too many.*{WHAT_FITS}"):
        split(IndexedList(products, np.empty((0, _DIM), dtype=np.float32)))


#: A store of three files: one product to browse, and two and three to search.
_PARTS: Final = [np.array(rows) for rows in ([0], [1, 2], [5, 3, 4])]


@pytest.fixture
def listed() -> IndexedList:
    departments = ("Kitchen", "Garden", "Garden", "Kitchen", "Kitchen", "Kitchen")
    products = [_product(number, department) for number, department in enumerate(departments)]
    return IndexedList(products, _pointing([0, 1, 2, 3, 3, 4]))


def _ids(shard: bytes) -> list[str]:
    return [id_ for (id_,) in _select(shard, "SELECT id FROM products ORDER BY rowid")]


def _select(shard: bytes, sql: str) -> list[tuple[str, ...]]:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.deserialize(shard)
        return conn.execute(sql).fetchall()


def test_a_product_id_names_the_file_it_is_in(listed: IndexedList) -> None:
    files = shard_files(listed, _PARTS)
    assert _ids(files[shard_relpath(0)]) == ["P0"]
    assert _ids(files[shard_relpath(1)]) == ["S01-P1", "S01-P2"]
    assert _ids(files[shard_relpath(2)]) == ["S02-P5", "S02-P3", "S02-P4"]


def test_shipped_ids_tell_what_each_product_is_called_in_the_store(listed: IndexedList) -> None:
    assert shipped_ids(listed.products, _PARTS) == {
        "P0": "P0",
        "P1": "S01-P1",
        "P2": "S01-P2",
        "P3": "S02-P3",
        "P4": "S02-P4",
        "P5": "S02-P5",
    }


@pytest.mark.parametrize("id_", ["S07-BLUE", "NB-990"])
def test_a_shops_own_id_never_leads_to_the_wrong_file(id_: str) -> None:
    """A browser looks for S07-BLUE in file 7, and for NB-990 in the first file."""
    mug = Product(id=id_, title="Blue Mug", category="Kitchen")
    one: Rows = np.array([0])
    files = shard_files(_alike([mug]), [one, one])
    assert _ids(files[shard_relpath(0)]) == [{"S07-BLUE": "S00-S07-BLUE"}.get(id_, id_)]
    assert _ids(files[shard_relpath(1)]) == [f"S01-{id_}"]


def test_each_product_keeps_its_own_vector(listed: IndexedList) -> None:
    """Rows of a file are in the order given, the vectors like the products."""
    shipped = [listed.products[row].model_copy(update={"id": f"S02-P{row}"}) for row in (5, 3, 4)]
    rows = [product_row(number, product) for number, product in enumerate(shipped)]
    expected = build_shard_sqlite(rows, _pointing([4, 3, 3]))
    assert shard_files(listed, _PARTS)[shard_relpath(2)] == expected


def test_the_first_file_counts_the_products_of_the_whole_store(listed: IndexedList) -> None:
    first = shard_files(listed, _PARTS)[shard_relpath(0)]
    counts = dict(_select(first, "SELECT category, total FROM _edgereco_global_counts"))
    assert counts == {"": 6, "Garden": 2, "Kitchen": 4}


def _router(listed: IndexedList) -> NDArray[np.float32]:
    raw = shard_files(listed, _PARTS)[IVF_CENTROIDS_NAME]
    return np.frombuffer(raw, dtype="<f4").reshape(len(_PARTS), _DIM)


def test_a_search_is_sent_to_the_files_whose_products_are_closest_to_it(
    listed: IndexedList,
) -> None:
    garden = _pointing([1, 2]).sum(axis=0) / np.sqrt(2)
    kitchen = _pointing([3, 3, 4]).sum(axis=0) / np.sqrt(5)
    np.testing.assert_allclose(_router(listed)[1:], [garden, kitchen], atol=1e-6)


def test_the_first_file_takes_no_place_in_the_routing(listed: IndexedList) -> None:
    """Every search reads it anyway, so its center is zero: no search is ever closest to it."""
    assert not _router(listed)[0].any()
