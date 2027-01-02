"""Which products hold the words typed. The browser's ``wordMatch.test.ts`` asks the same."""

from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from tests.committed_bundle import materialize

from edgereco.catalog.models import Product
from edgereco.reco.word_match import STOP_WORDS, fts_tokens, match_words, straight_apostrophes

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


def test_should_ignore_the_same_little_words_as_the_browser() -> None:
    source = (
        Path(__file__).resolve().parents[3].parent
        / "frontend/packages/edgereco-browser/src/engine/wordMatch.ts"
    ).read_text(encoding="utf-8")
    mirrored = re.search(r"STOP_WORDS: [^=]+= ([^;]+);", source)
    assert mirrored is not None, "wordMatch.ts no longer declares STOP_WORDS"
    assert set("".join(re.findall(r'"([^"]+)"', mirrored[1])).split()) == STOP_WORDS


@pytest.mark.parametrize("query", ["dog crate", "CRATE barnaby", "metal crate talvi"])
def test_should_find_every_word_when_the_name_or_brand_holds_it(query: str) -> None:
    assert match_words(query)(_CRATE).every_word


@pytest.mark.parametrize("query", ["a crate for the dog", "please show me a dog crate"])
def test_should_not_ask_a_name_for_little_words(query: str) -> None:
    assert match_words(query)(_CRATE).every_word


def test_should_count_a_lone_word() -> None:
    assert match_words("with a crate")(_CRATE).every_word


def test_should_read_the_apostrophe_a_phone_types_as_the_plain_one() -> None:
    typed = "Women\u2019s \u2018best\u2018 a\u02bc b\u00b4 c`"
    assert straight_apostrophes(typed) == "Women's 'best' a' b' c'"


@pytest.mark.parametrize(
    ("title", "query"),
    [
        ("Women\u2019s Trail Shoe", "women's trail shoe"),
        ("Kink-Free Garden Hose", "kink free garden hose"),
        ("Kink Free Garden Hose", "kink-free garden hose"),
    ],
)
def test_should_know_a_name_by_any_apostrophe_or_hyphen(title: str, query: str) -> None:
    match = match_words(query)(_CRATE.model_copy(update={"title": title}))
    assert match.every_word
    assert match.whole_name


@pytest.mark.parametrize("query", ["pet crate", "indoor crate", "travel crate"])
def test_should_not_count_what_says_nothing_of_this_product_alone(query: str) -> None:
    """Its category, tags and description are shared with thousands of other products."""
    assert not match_words(query)(_CRATE).every_word


@pytest.mark.parametrize("query", ["dog crate 36 inch", "metal dog crete", "crete", "with", ""])
def test_should_not_claim_every_word_when_one_is_missing_or_none_was_typed(query: str) -> None:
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
