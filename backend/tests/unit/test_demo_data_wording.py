"""What we say about the demo products matches the products we ship.

The footer, README and NOTICE once said every product was invented while the signed
bundle held 999,280 built from real listings. So these numbers are counted from the
bundle itself: ship different products and the tests fail until the words change too.
"""

from __future__ import annotations

import json
import re
from functools import cache
from pathlib import Path
from typing import Final, NamedTuple

import pytest
from tests.committed_bundles import CATALOG

from edgereco.catalog.synthetic import load_vocab

_REPO: Final = Path(__file__).resolve().parents[3]
_FOOTER: Final[str] = json.loads(
    (_REPO / "frontend/app/src/catalog-attribution.json").read_text(encoding="utf-8")
)["statement"]
_NOTICE: Final[str] = (_REPO / "NOTICE").read_text(encoding="utf-8")


class _Origins(NamedTuple):
    """Where the shipped products come from."""

    written_here: int
    from_listings: int
    listings: int


@cache
def _origins() -> _Origins:
    """Count the bundle: a product is ours only when its brand is one we invented."""
    ours = {
        brand
        for category in load_vocab().categories
        for brand in (*category.brands, *category.shelf_brands)
    }
    rows = (shard.query("SELECT id, brand FROM products") for shard in CATALOG.databases)
    products = [product for shard in rows for product in shard]
    listed = [product_id for product_id, brand in products if brand not in ours]
    # An id reads S02-B0C5KBVGKK-3: shard, the listing's own id, copy number.
    listings = {product_id.split("-")[1] for product_id in listed}
    return _Origins(len(products) - len(listed), len(listed), len(listings))


def test_the_footer_counts_the_products_written_here() -> None:
    assert f"{_origins().written_here:,} products written for this project" in _FOOTER


def test_notice_gives_every_count() -> None:
    stated = set(re.findall(r"\d[\d,]*\d", _NOTICE))
    assert {f"{count:,}" for count in _origins()} <= stated


@pytest.mark.parametrize("words", [_FOOTER, _NOTICE], ids=["footer", "NOTICE"])
def test_amazon_is_credited_exactly_when_its_listings_ship(words: str) -> None:
    assert ("dataset of Amazon listings" in words) == (_origins().from_listings > 0)
