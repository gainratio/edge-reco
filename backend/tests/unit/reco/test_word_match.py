"""Was a product's whole name typed? The browser's ``wordMatch.test.ts`` asks the same."""

from __future__ import annotations

import sqlite3
from contextlib import closing

import numpy as np
import pytest
from tests.committed_bundle import materialize

from edgereco.catalog.models import Product
from edgereco.catalog.sharded_bundle import build_shard_sqlite
from edgereco.reco.word_match import fts_tokens, is_whole_name, straight_apostrophes

_CRATE = Product(
    id="crate-30",
    title="Barnaby Wags Métal Dog Crate | 30 inch | With Divider",
    description="Folds flat for travel.",
    category="Pet Supplies",
    tags=["dog-crates", "indoor"],
    brand="Talvi & Mond",
)


def test_should_split_text_exactly_as_the_keyword_index_does() -> None:
    """Every product of a shipped shard, against the words FTS5 itself stored for it."""
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(materialize("shards/shard_00.sqlite"))
        db.execute("CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, products_fts, instance)")
        indexed: dict[int, set[str]] = {}
        for row, term in db.execute("SELECT doc, term FROM temp.words"):
            indexed.setdefault(row, set()).add(term)
        texts = (
            "SELECT rowid, title || ' ' || category || ' ' || tags || ' ' || brand FROM products"
        )
        split = {row: set(fts_tokens(text)) for row, text in db.execute(texts)}
    assert len(split) > 1000
    assert split == indexed


@pytest.mark.parametrize(
    "name",
    [
        "Briselgale Men's Polo Shirt | Stretch Fabric",
        "Salt & Pepper Mill, Set of 2 (Matte-Black)",
        "Kink-Free Hose 5/8 in. x 50 ft",
        "Women\u2019s Crème Brûlée T-Shirt",
        "Vitamin B12 1,000 mcg | ½ oz",
        "हिन्दी सीखें किताब | भाग २",
        "Мой чайник | 한국어 | がま口",
    ],
)
def test_should_split_a_name_as_sqlite_does(name: str) -> None:
    row = (0, "S00-0", name, "", "", "", "[]", "", 9.99, 0.5, 0.5, "", b"")
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(build_shard_sqlite([row], np.eye(1, 384, dtype=np.float32)))
        db.execute("CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, products_fts, instance)")
        indexed = [term for (term,) in db.execute("SELECT term FROM temp.words ORDER BY offset")]
    assert fts_tokens(name) == indexed


def test_should_read_the_apostrophe_a_phone_types_as_the_plain_one() -> None:
    typed = "Women\u2019s \u2018best\u2018 a\u02bc b\u00b4 c`"
    assert straight_apostrophes(typed) == "Women's 'best' a' b' c'"


@pytest.mark.parametrize(
    ("query", "is_the_name"),
    [
        (_CRATE.title, True),
        ("barnaby wags metal dog crate, 30 inch, with divider", True),
        ("Barnaby Wags Metal Dog Crate", False),
        ("Metal Dog Crate Barnaby Wags 30 inch With Divider", False),
    ],
)
def test_should_know_the_whole_name_however_it_is_punctuated(query: str, is_the_name: bool) -> None:
    assert is_whole_name(query)(_CRATE) is is_the_name


@pytest.mark.parametrize(
    ("title", "query"),
    [
        ("Women's Trail Shoe", "women\u2019s trail shoe"),
        ("Women\u2019s Trail Shoe", "womens trail shoe"),
        ("Kink-Free Garden Hose", "kink free garden hose"),
        ("Kink Free Garden Hose", "kink-free garden hose"),
        ("Salt & Pepper Mill", "salt and pepper mill"),
    ],
)
def test_should_know_a_name_when_it_is_written_from_memory(title: str, query: str) -> None:
    assert is_whole_name(query)(_CRATE.model_copy(update={"title": title}))
