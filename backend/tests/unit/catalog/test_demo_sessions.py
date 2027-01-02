"""What the demo store says people buy together.

The baskets are made up, so nothing but this vocabulary keeps a necklace from turning up
next to running shorts. Every basket is filled for one occasion, such as a hike or a new phone.
"""

from __future__ import annotations

from itertools import chain, repeat
from pathlib import Path
from typing import Final

from edgereco.catalog.synthetic import first_rows, load_vocab
from edgereco.reco.cooccurrence import SessionLog, cooccurrence_from_log
from scripts.gen_demo_sessions import session_log

COMMITTED: Final = (
    Path(__file__).resolve().parents[3] / "examples/source/demo_sessions.jsonl"
).read_text("utf-8")
VOCAB: Final = load_vocab()
#: The shelf of each product a visitor can browse.
SHELF: Final = dict(
    zip(
        [row.asin for row in first_rows(VOCAB)],
        chain.from_iterable(
            repeat(leaf, leaf.count) for category in VOCAB.categories for leaf in category.leaves
        ),
        strict=True,
    )
)
BASKETS: Final = [
    [event.product_id for event in SessionLog.model_validate_json(line).events]
    for line in COMMITTED.splitlines()
]
GOES_WITH: Final = cooccurrence_from_log(COMMITTED).neighbors
#: "Frequently bought together" shows this many products.
SHOWN: Final = 3
#: The least number of products for which those three are of three different kinds.
VARIED: Final = 600


def test_should_be_the_log_that_the_script_writes() -> None:
    assert session_log(VOCAB) == COMMITTED


def test_should_name_more_than_it_shows_first_for_every_product_a_visitor_can_browse() -> None:
    assert GOES_WITH.keys() == SHELF.keys()
    assert [product for product, others in GOES_WITH.items() if len(others) <= SHOWN] == []


def test_should_mostly_lead_with_different_kinds_of_things() -> None:
    kinds = [{SHELF[other.id].path for other in others[:SHOWN]} for others in GOES_WITH.values()]

    assert sum(len(shown) == SHOWN for shown in kinds) >= VARIED


def test_should_fill_every_basket_for_one_occasion() -> None:
    aimless = [
        basket
        for basket in BASKETS
        if not set.intersection(*(set(SHELF[product].bought_for) for product in basket))
    ]

    assert aimless == []


def test_should_not_put_two_of_a_kind_in_a_basket() -> None:
    kinds = [[SHELF[product].path for product in basket] for basket in BASKETS]

    assert [shelves for shelves in kinds if len(set(shelves)) < len(shelves)] == []
