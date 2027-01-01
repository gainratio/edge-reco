"""Every product we ship is invented. This opens the shipped files and checks each one.

The site, the README and NOTICE say no product or brand in the demo store is real. Real
marketplace listings once replaced the invented ones behind that sentence, and the only
test compared two copies of the sentence. So this one reads what a visitor downloads,
every shard of every bundle, and holds each product to the committed vocabulary
(``synthetic_vocab.json``). The checks are the functions in ``CHECKS``.
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import Final, NamedTuple

import pytest
from defusedxml.ElementTree import fromstring
from tests.committed_bundles import PUBLIC_IMAGES, SHIPPED, CatalogueDatabase

from edgereco.catalog.models import Product
from edgereco.catalog.product_icons import icon_for
from edgereco.catalog.publish import CatalogMeta
from edgereco.catalog.synthetic import TITLE_SEP, Leaf, load_vocab

#: An Amazon listing id: "B0" and eight more letters or digits.
_MARKETPLACE_ID: Final = re.compile(r"B0[0-9A-Z]{8}")
#: NB- and a catalog number; in a shard, the shard goes in front and the option behind.
_OUR_ID: Final = re.compile(r"(S\d{2}-)?NB-\d{5,6}(-\d{1,2})?")
#: A capitalised word with its vowels dropped, like "Blk" or "2Pk". "144Hz" is a real unit.
_CLIPPED_WORD: Final = re.compile(r"\b\d*(?!Hz\b)[B-DF-HJ-NP-TV-XZ][b-df-hj-np-tv-xz]+\b")
_QUERY: Final = "SELECT id, category, brand, title, image_url FROM products"


class ShippedProduct(NamedTuple):
    """The fields a shopper sees, as they sit in the signed database."""

    id: str
    department: str
    brand: str
    title: str
    picture: str

    @property
    def name_and_details(self) -> tuple[str, list[str]]:
        """Split "Acme Mouse | Silent | Black" into "Mouse" and ["Silent", "Black"]."""
        head, *details = self.title.split(TITLE_SEP)
        return head.removeprefix(f"{self.brand} "), details


@dataclass(frozen=True)
class _ShelfRules:
    """What the vocabulary allows after one product name, and the icon its shelf has."""

    details: frozenset[str] = frozenset()
    icons: frozenset[str] = frozenset()

    def including(self, department: str, leaf: Leaf) -> _ShelfRules:
        on_shelf = Product(id="", title="", category=department, subcategories=list(leaf.path))
        return _ShelfRules(
            self.details.union(*leaf.variants), self.icons | {icon_for(on_shelf).name}
        )


@cache
def _brands() -> Mapping[str, frozenset[str]]:
    return {category.name: frozenset(category.brands) for category in load_vocab().categories}


@cache
def _shelves() -> Mapping[tuple[str, str], _ShelfRules]:
    """Rules by (department, product name). Two shelves may share a name."""
    rules: defaultdict[tuple[str, str], _ShelfRules] = defaultdict(_ShelfRules)
    for category in load_vocab().categories:
        for leaf in category.leaves:
            for noun in leaf.nouns:
                key = (category.name, noun)
                rules[key] = rules[key].including(category.name, leaf)
    return dict(rules)


def _rules_for(product: ShippedProduct) -> _ShelfRules | None:
    name, _ = product.name_and_details
    return _shelves().get((product.department, name))


@dataclass(frozen=True)
class _Picture:
    icon: str
    brands: frozenset[str]


@cache
def _picture(url: str) -> _Picture | None:
    """What a picture draws and every invented brand its text names; None if it is missing."""
    path = PUBLIC_IMAGES / Path(url).name
    if not path.is_file():
        return None
    svg = fromstring(path.read_text("utf-8"))
    words = " ".join([svg.get("aria-label", ""), *svg.itertext()]).casefold()
    named = (b for brands in _brands().values() for b in brands if b.casefold() in words)
    icon = next(node.get("data-icon") for node in svg.iter() if node.get("data-icon"))
    return _Picture(icon, frozenset(named))


def brand_is_invented(product: ShippedProduct) -> bool:
    return product.brand in _brands().get(product.department, ())


def title_is_made_of_our_words(product: ShippedProduct) -> bool:
    """One product name from the vocabulary, then only details written for its shelf."""
    rules = _rules_for(product)
    return rules is not None and rules.details.issuperset(product.name_and_details[1])


def title_has_no_clipped_word(product: ShippedProduct) -> bool:
    return _CLIPPED_WORD.search(product.title) is None


def picture_fits_the_shelf(product: ShippedProduct) -> bool:
    picture, rules = _picture(product.picture), _rules_for(product)
    return picture is not None and rules is not None and picture.icon in rules.icons


def picture_names_no_other_brand(product: ShippedProduct) -> bool:
    picture = _picture(product.picture)
    return picture is not None and picture.brands <= {product.brand}


def id_is_ours(product: ShippedProduct) -> bool:
    return _OUR_ID.fullmatch(product.id) is not None


def id_holds_no_marketplace_listing(product: ShippedProduct) -> bool:
    return _MARKETPLACE_ID.search(product.id) is None


CHECKS: Final[tuple[Callable[[ShippedProduct], bool], ...]] = (
    brand_is_invented,
    title_is_made_of_our_words,
    title_has_no_clipped_word,
    picture_fits_the_shelf,
    picture_names_no_other_brand,
    id_is_ours,
    id_holds_no_marketplace_listing,
)


@dataclass(frozen=True)
class _Inspection:
    """How many products a database holds, and the ones each check turned down."""

    opened: int
    refused: Mapping[str, list[ShippedProduct]]


@cache
def _inspect(database: CatalogueDatabase) -> _Inspection:
    products = [ShippedProduct(*row) for row in database.query(_QUERY)]
    refused = {check.__name__: [p for p in products if not check(p)] for check in CHECKS}
    return _Inspection(len(products), refused)


@pytest.mark.parametrize("bundle", SHIPPED)
def test_every_product_in_the_bundle_was_opened(bundle: str) -> None:
    # Guard the guard: a shard nobody read would pass every check below.
    signed = CatalogMeta.model_validate_json(SHIPPED[bundle].read("catalog_meta.json"))
    opened = sum(_inspect(database).opened for database in SHIPPED[bundle].databases)
    assert opened == signed.product_count


@pytest.mark.parametrize("bundle", SHIPPED)
@pytest.mark.parametrize("check", [check.__name__ for check in CHECKS])
def test_every_product(check: str, bundle: str) -> None:
    databases = SHIPPED[bundle].databases
    refused = [product for db in databases for product in _inspect(db).refused[check]]
    spread = refused[:: len(refused) // 4 + 1]
    assert not refused, f"{len(refused):,} products in {bundle} fail {check}, e.g. {spread}"
