"""Which products hold the words typed. The browser's ``wordMatch.test.ts`` asks the same."""

from __future__ import annotations

import sqlite3
from contextlib import closing

import pytest
from tests.committed_bundle import materialize

from edgereco.catalog.models import Product
from edgereco.reco.word_match import fts_tokens, match_words

_CRATE = Product(
    id="crate-30",
    title="Barnaby Wags Métal Dog Crate | 30 inch | With Divider",
    description="Folds flat for travel.",
    category="Pet Supplies",
    tags=["dog-crates", "indoor"],
    brand="Barnaby Wags",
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
    "query",
    ["dog crate", "CRATE barnaby", "metal crate", "pet crate", "indoor dog-crates"],
)
def test_should_find_every_word_when_any_indexed_field_holds_it(query: str) -> None:
    assert match_words(query)(_CRATE).every_word


@pytest.mark.parametrize(
    "query",
    ["dog travel", "dog crate 36 inch", "metal dog crete", "crate", "crate Crate", ""],
)
def test_should_not_claim_every_word_when_one_is_missing_or_alone(query: str) -> None:
    assert not match_words(query)(_CRATE).every_word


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
    assert match_words(query)(_CRATE).whole_name is is_the_name
