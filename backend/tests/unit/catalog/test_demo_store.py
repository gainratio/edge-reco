"""The demo store's files: what each holds, and what its stored vectors are made of.

The store is the real one, 61 files and 360 shelves, with two products on a shelf. A stand-in
for the language model keeps it fast.
"""

from __future__ import annotations

import shutil
import sqlite3
from collections import Counter
from collections.abc import Iterator
from contextlib import closing
from dataclasses import dataclass
from functools import cached_property
from itertools import islice
from pathlib import Path
from typing import Final

import numpy as np
import pytest
from numpy.typing import NDArray
from tests.fake_encoder import FakeEncoder

from edgereco.catalog.demo_store import shelf_shard, stage_sale, stage_store, stored_vectors
from edgereco.catalog.models import Product
from edgereco.catalog.sharded_bundle import IVF_CENTROIDS_NAME, build_shard_sqlite, shard_relpath
from edgereco.catalog.synthetic import generate_rows, load_vocab
from edgereco.catalog.turboquant import build_rotation_matrix

_PRODUCTS: Final = 720 + 360 * 2
#: A record is an 8-byte row id, a 4-byte scale and 96 bytes of codes, four numbers to a byte.
_HEADER: Final = 12
_RECORD: Final = 108


def _codes(payload: bytes) -> list[bytes]:
    """The 96 stored bytes of every vector in a shard, in row order."""
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.deserialize(payload)
        blocks = conn.execute("SELECT data FROM vector0_products_embedding ORDER BY rowid1")
        data = b"".join(block for (block,) in blocks)
    return [data[start + _HEADER : start + _RECORD] for start in range(0, len(data), _RECORD)]


def _mug(brand: str, lid: str, color: str) -> Product:
    return Product(
        id=f"{brand}-{lid}",
        title=f"{brand} Travel Mug | 12 oz | {lid} | {color}",
        category="Home & Kitchen",
        tags=["insulated-tumblers"],
        brand=brand,
    )


def test_products_of_one_kind_store_the_same_first_two_thirds() -> None:
    """That is what lets a million vectors compress to a third less than their size."""
    mugs = [
        _mug("Acme", "Leakproof Lid", "Navy"),
        _mug("Zenith", "Leakproof Lid", "Red"),
        _mug("Acme", "Flip Lid", "Navy"),
    ]
    acme, zenith, flip = _codes(build_shard_sqlite(mugs, stored_vectors(mugs, FakeEncoder())))
    assert acme[:64] == zenith[:64]
    assert acme[64:] != zenith[64:]
    assert acme[:64] != flip[:64]


def _last_third(vectors: NDArray[np.float32]) -> NDArray[np.float32]:
    """Which way the last 128 numbers of each vector point, after the quantizer's rotation."""
    part = vectors @ build_rotation_matrix(384)[:, 256:]
    return part / np.linalg.norm(part, axis=1, keepdims=True)


def test_the_last_third_of_a_stored_vector_is_the_products_own() -> None:
    mugs = [_mug("Acme", "Leakproof Lid", "Navy"), _mug("Zenith", "Leakproof Lid", "Red")]
    stored, own = stored_vectors(mugs, FakeEncoder()), FakeEncoder().encode(mugs)
    np.testing.assert_allclose(_last_third(stored), _last_third(own), atol=1e-5)


@dataclass(frozen=True)
class _Staged:
    """A store on disk, ready to sign."""

    path: Path

    @cached_property
    def shards(self) -> list[bytes]:
        return [(self.path / shard_relpath(number)).read_bytes() for number in range(61)]

    def select(self, sql: str, shard: int) -> list[tuple[str, ...]]:
        with closing(sqlite3.connect(":memory:")) as conn:
            conn.deserialize(self.shards[shard])
            return conn.execute(sql).fetchall()

    def every(self, sql: str) -> Iterator[tuple[int, tuple[str, ...]]]:
        """A query's rows from every shard, each with its shard's number."""
        return ((n, row) for n in range(len(self.shards)) for row in self.select(sql, n))


@pytest.fixture(scope="module")
def staged(tmp_path_factory: pytest.TempPathFactory) -> _Staged:
    path = tmp_path_factory.mktemp("store")
    stage_store(path, load_vocab(), FakeEncoder(), products=_PRODUCTS)
    return _Staged(path)


def test_the_store_holds_every_product_once_with_its_whole_name(staged: _Staged) -> None:
    shipped = {
        id_.removeprefix(f"S{shard:02d}-"): (title, brand)
        for shard, (id_, title, brand) in staged.every("SELECT id, title, brand FROM products")
    }
    made = {row.asin: (row.title, row.brand_name) for row in islice(generate_rows(), _PRODUCTS)}
    assert len(made) == _PRODUCTS
    assert shipped == made


def test_the_first_shard_holds_the_first_720_and_their_descriptions(staged: _Staged) -> None:
    rows = staged.select("SELECT id, description, tags FROM products ORDER BY rowid", 0)
    assert [row[0] for row in rows] == [f"NB-{number:05d}" for number in range(1, 721)]
    assert all(description for _, description, _ in rows)
    assert rows[0][2] == "accessories maintenance,-upkeep-&-repairs screen-protectors"


def test_every_other_shard_holds_six_neighbouring_shelves(staged: _Staged) -> None:
    shelves = [(c.name, s.path[-1].lower().replace(" ", "-")) for c, s in load_vocab().shelves]
    for number in range(1, 61):
        rows = staged.select("SELECT category, tags FROM products ORDER BY rowid", number)
        assert list(dict.fromkeys(rows)) == shelves[6 * number - 6 : 6 * number]
        assert len({category for category, _ in rows}) == 1


def test_only_the_first_shard_spends_bytes_on_descriptions(staged: _Staged) -> None:
    described = Counter(n for n, _ in staged.every("SELECT 1 FROM products WHERE description<>''"))
    assert described == {0: 720}


def test_the_first_shard_counts_the_whole_store(staged: _Staged) -> None:
    counted = Counter(category for _, (category,) in staged.every("SELECT category FROM products"))
    assert dict(staged.select("SELECT * FROM _edgereco_global_counts", 0)) == {
        **counted,
        "": _PRODUCTS,
    }


def test_a_search_is_sent_to_the_shard_whose_products_it_is_closest_to(staged: _Staged) -> None:
    centers = np.fromfile(staged.path / IVF_CENTROIDS_NAME, dtype="<f4").reshape(61, 384)
    np.testing.assert_allclose(np.linalg.norm(centers[1:], axis=1), 1, atol=1e-5)
    shard = shelf_shard(load_vocab(), 9, FakeEncoder(), products=_PRODUCTS)
    assert set((shard.vectors @ centers.T).argmax(axis=1)) == {9}


def test_the_first_shard_never_takes_a_place_in_the_routing(staged: _Staged) -> None:
    """Every search reads it anyway, so its center is zero: no query is ever closest to it."""
    centers = np.fromfile(staged.path / IVF_CENTROIDS_NAME, dtype="<f4").reshape(61, 384)
    assert not centers[0].any()


def test_the_store_ships_exactly_the_pictures_its_products_use(staged: _Staged) -> None:
    used = {url for _, (url,) in staged.every("SELECT image_url FROM products")}
    drawn = {f"/images/{file.name}" for file in (staged.path / "images").iterdir()}
    assert used == drawn


def test_scores_differ_between_products_and_stay_in_range(staged: _Staged) -> None:
    scores = [
        (float(popularity), float(freshness))
        for _, (popularity, freshness) in staged.every(
            "SELECT popularity_score, freshness_score FROM products"
        )
    ]
    for values in zip(*scores, strict=True):
        assert 0 <= min(values) < 0.1
        assert 0.9 < max(values) <= 1
        assert len(set(values)) > 200


def test_the_sale_cuts_four_prices_and_changes_nothing_else(
    staged: _Staged, tmp_path: Path
) -> None:
    shutil.copytree(staged.path, tmp_path, dirs_exist_ok=True)
    stage_sale(tmp_path)
    everything = "SELECT * FROM products ORDER BY rowid"
    before, after = (_Staged(path).select(everything, 0) for path in (staged.path, tmp_path))
    price = 8
    assert [row[price] for row in before[:4]] == [13.99, 9.99, 11.99, 9.99]
    assert [row[price] for row in after[:4]] == [11.99, 7.99, 9.99, 7.99]
    assert [row[:price] + row[price + 1 :] for row in after] == [
        row[:price] + row[price + 1 :] for row in before
    ]
    assert after[4:] == before[4:]
