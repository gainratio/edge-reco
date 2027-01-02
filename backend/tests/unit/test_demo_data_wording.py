"""What we say about the demo products matches the products we ship.

The footer, README and NOTICE say that every product and brand is made up. They once said
so while the signed bundle held 999,280 products built from real listings. So this reads the
bundle itself: ship other products and it fails until the words change too.
"""

from __future__ import annotations

import json
import re
from functools import cache
from pathlib import Path
from typing import Final

import pytest
from tests.committed_bundles import CATALOG

from edgereco.catalog.synthetic import load_vocab

_REPO: Final = Path(__file__).resolve().parents[3]
_FOOTER: Final[str] = json.loads(
    (_REPO / "frontend/app/src/catalog-attribution.json").read_text(encoding="utf-8")
)["statement"]
_NOTICE: Final[str] = (_REPO / "NOTICE").read_text(encoding="utf-8")


@cache
def _shipped() -> list[tuple[str, ...]]:
    """The department and brand of every product in the signed bundle."""
    shards = (shard.query("SELECT category, brand FROM products") for shard in CATALOG.databases)
    return [product for shard in shards for product in shard]


@pytest.mark.parametrize("words", [_FOOTER, _NOTICE], ids=["footer", "NOTICE"])
def test_we_say_everything_is_made_up_exactly_when_it_is(words: str) -> None:
    ours = {
        (category.name, brand)
        for category in load_vocab().categories
        for brand in (*category.brands, *category.shelf_brands)
    }
    said = "Every product and brand in the demo store is made up" in words
    assert said == ours.issuperset(_shipped())


def test_notice_counts_what_ships() -> None:
    departments, brands = map(set, zip(*_shipped(), strict=True))
    stated = set(re.findall(r"\d[\d,]*", _NOTICE))
    assert {f"{count:,}" for count in (len(_shipped()), len(brands), len(departments))} <= stated
