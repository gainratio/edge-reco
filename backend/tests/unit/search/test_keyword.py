import json
import sqlite3
from contextlib import closing

import numpy as np
import pytest
from tests.committed_bundle import materialize

from edgereco.catalog.models import Product
from edgereco.catalog.sharded_bundle import ProductRow, build_shard_sqlite
from edgereco.search.keyword import KeywordSearcher


def _products() -> list[Product]:
    return [
        Product(
            id="1",
            title="Wireless Bluetooth Headphones",
            category="Electronics",
            tags=["wireless", "audio"],
        ),
        Product(
            id="2",
            title="Cotton Running Shorts",
            category="Clothing",
            tags=["cotton", "running"],
        ),
        Product(
            id="3",
            title="Bluetooth Speaker Portable",
            category="Electronics",
            tags=["bluetooth", "speaker"],
        ),
    ]


def test_keyword_search_returns_relevant() -> None:
    searcher = KeywordSearcher.build(_products())
    results = searcher.search("bluetooth headphones", k=3)
    assert len(results) > 0
    top_ids = [r[0] for r in results]
    assert "1" in top_ids


def test_keyword_search_limit() -> None:
    searcher = KeywordSearcher.build(_products())
    results = searcher.search("bluetooth", k=1)
    assert len(results) == 1


def test_keyword_search_no_match() -> None:
    searcher = KeywordSearcher.build(_products())
    results = searcher.search("xyzzy quantum", k=5)
    assert results == []


def test_keyword_search_empty_query() -> None:
    searcher = KeywordSearcher.build(_products())
    results = searcher.search("", k=5)
    assert results == []


def test_should_find_nothing_in_a_shop_without_products() -> None:
    assert KeywordSearcher.build([]).search("red mug") == []


def _assert_ranked_as_sqlite_ranks(shard: bytes, query: str) -> None:
    """The browser searches with SQLite's bm25(); Python has to find the same products."""
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(shard)
        rows = db.execute("SELECT id, title, category, tags_json, brand FROM products")
        products = [
            Product(id=id_, title=title, category=category, tags=json.loads(tags), brand=brand)
            for id_, title, category, tags, brand in rows
        ]
        indexed = db.execute(
            "SELECT p.id, -bm25(products_fts) FROM products_fts AS f"
            " JOIN products AS p ON p.rowid = f.rowid WHERE products_fts MATCH ?"
            " ORDER BY bm25(products_fts), f.rowid LIMIT 30",
            (" OR ".join(f'"{word}"' for word in query.split()),),
        ).fetchall()
    found = KeywordSearcher.build(products).search(query, k=30)
    assert [id_ for id_, _ in found] == [id_ for id_, _ in indexed]
    assert [score for _, score in found] == pytest.approx([s for _, s in indexed], abs=1e-5)


@pytest.mark.parametrize(
    "query",
    [
        "wall clock",
        "men's polo shirt",
        "t-shirt, black",
        "stainless steel water bottle 24 oz",
        "crème brûlée torch",
    ],
)
def test_should_rank_a_shipped_shard_as_its_own_index_does(query: str) -> None:
    _assert_ranked_as_sqlite_ranks(materialize("shards/shard_00.sqlite"), query)


def test_should_give_a_word_that_most_products_hold_almost_no_weight() -> None:
    """In a shop full of T-shirts "t-shirt" says nothing, so the shorter name with "red" wins."""
    titles = ("Red T-Shirt with Long Sleeves", "Red Mug", "Blue T-Shirt", "Green T-Shirt", "Cap")
    rows: list[ProductRow] = [
        (row, f"S00-{row}", title, "", "", "", "[]", "", 9.99, 0.5, 0.5, "", b"")
        for row, title in enumerate(titles)
    ]
    shop = build_shard_sqlite(rows, np.eye(384, dtype=np.float32)[: len(rows)])
    _assert_ranked_as_sqlite_ranks(shop, "red t-shirt")
