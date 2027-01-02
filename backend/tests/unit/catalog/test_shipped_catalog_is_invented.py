"""Every product we ship is invented. This opens the shipped files and checks each one.

The site, the README and NOTICE say that no product or brand in the demo store is real, and
that there are a million different ones. Real marketplace listings once replaced the invented
ones behind that sentence, and the only test compared two copies of the sentence. So this one
reads what a visitor downloads, every shard of every bundle, and holds each product to the
committed vocabulary (``synthetic_vocab.json``). The checks are the functions in ``CHECKS``.
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Callable, Iterator, Mapping
from functools import cache
from itertools import chain
from pathlib import Path
from typing import Final, NamedTuple

import pytest
from defusedxml.ElementTree import fromstring
from tests.color_words import without_colors
from tests.committed_bundles import CATALOG, PUBLIC_IMAGES, SHIPPED, CatalogueDatabase

from edgereco.catalog.publish import CatalogMeta
from edgereco.catalog.synthetic import TITLE_SEP, load_vocab

#: An Amazon listing id: "B0" and eight more letters or digits.
_MARKETPLACE_ID: Final = re.compile(r"B0[0-9A-Z]{8}")
#: NB- and a catalog number. In a store of many files, the number of the file goes in front.
_OUR_ID: Final = re.compile(r"(S\d{2}-)?NB-\d{5,7}")
#: A capitalised word with its vowels dropped, like "Blk" or "2Pk". "144Hz" is a real unit.
_CLIPPED_WORD: Final = re.compile(r"\b\d*(?!Hz\b)[B-DF-HJ-NP-TV-XZ][b-df-hj-np-tv-xz]+\b")
_QUERY: Final = "SELECT id, category, brand, title, image_url FROM products"
#: The largest release that ``@gainratio/browser`` 0.4.7 opens: distinct chunks, files and
#: unpacked bytes. It refuses a larger one, and the store would not start.
_MOST_CHUNKS: Final = 4_096
_MOST_FILES: Final = 1_024
_MOST_BYTES: Final = 512 * 1024 * 1024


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


class _ShelfRules(NamedTuple):
    """What the vocabulary allows after one product name, and the icon its shelf has."""

    details: frozenset[str] = frozenset()
    icons: frozenset[str] = frozenset()


@cache
def _brands() -> Mapping[str, frozenset[str]]:
    """Every brand in the vocabulary, by department."""
    return {c.name: frozenset((*c.brands, *c.shelf_brands)) for c in load_vocab().categories}


def _shelves() -> Iterator[tuple[str, tuple[str, ...], frozenset[str], str]]:
    """Every shelf in the vocabulary: its department, product names, details and icon."""
    vocab = load_vocab()
    for category in vocab.categories:
        for leaf in category.leaves:
            yield category.name, leaf.nouns, frozenset(chain(*leaf.variants)), leaf.icon
        for shelf in category.shelves:
            details = frozenset(chain(*shelf.details, vocab.options[shelf.options]))
            yield category.name, shelf.names, details, shelf.icon


@cache
def _rules() -> Mapping[tuple[str, str], _ShelfRules]:
    """Rules by (department, product name). Two shelves may share a name."""
    rules: defaultdict[tuple[str, str], _ShelfRules] = defaultdict(_ShelfRules)
    for department, names, details, icon in _shelves():
        for name in names:
            known = rules[department, name]
            rules[department, name] = _ShelfRules(known.details | details, known.icons | {icon})
    return dict(rules)


def _rules_for(product: ShippedProduct) -> _ShelfRules | None:
    return _rules().get((product.department, product.name_and_details[0]))


class _Picture(NamedTuple):
    """What a picture draws, and every invented brand its text names."""

    icon: str
    brands: frozenset[str]


def _read_picture(drawing: str) -> _Picture:
    svg = fromstring(drawing)
    words = " ".join([svg.get("aria-label", ""), *svg.itertext()]).casefold()
    named = (brand for brand in chain(*_brands().values()) if brand.casefold() in words)
    icon = next(node.get("data-icon") for node in svg.iter() if node.get("data-icon"))
    return _Picture(icon, frozenset(named))


@cache
def _picture(url: str) -> _Picture | None:
    """The picture the site serves at ``url``, if there is one."""
    path = PUBLIC_IMAGES / Path(url).name
    return _read_picture(path.read_text("utf-8")) if path.is_file() else None


def brand_is_invented(product: ShippedProduct) -> bool:
    return product.brand in _brands().get(product.department, ())


def title_is_made_of_our_words(product: ShippedProduct) -> bool:
    """A product name from the vocabulary, then only details written for its shelf. Each part
    must be there in full, so a title that was cut short fails too."""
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


class _Inspection(NamedTuple):
    """The names in one database, and the products that each check turned down."""

    titles: list[str]
    refused: Mapping[str, list[ShippedProduct]]


@cache
def _inspect(database: CatalogueDatabase) -> _Inspection:
    products = [ShippedProduct(*row) for row in database.query(_QUERY)]
    refused = {check.__name__: [p for p in products if not check(p)] for check in CHECKS}
    return _Inspection([product.title for product in products], refused)


@pytest.mark.parametrize("bundle", SHIPPED)
def test_every_product_in_the_bundle_was_opened(bundle: str) -> None:
    # Guard the guard: a shard nobody read would pass every check below.
    signed = CatalogMeta.model_validate_json(SHIPPED[bundle].read("catalog_meta.json"))
    opened = sum(len(_inspect(database).titles) for database in SHIPPED[bundle].databases)
    assert opened == signed.product_count


@pytest.mark.parametrize("bundle", SHIPPED)
@pytest.mark.parametrize("check", [check.__name__ for check in CHECKS])
def test_every_product(check: str, bundle: str) -> None:
    databases = SHIPPED[bundle].databases
    refused = [product for db in databases for product in _inspect(db).refused[check]]
    spread = refused[:: len(refused) // 4 + 1]
    assert not refused, f"{len(refused):,} products in {bundle} fail {check}, e.g. {spread}"


def test_the_store_holds_a_million_different_products() -> None:
    """The first page says so. Only four pairs, all among the first 720, differ in no more
    than a color."""
    titles = [title for database in CATALOG.databases for title in _inspect(database).titles]
    assert len(titles) == 1_000_000
    assert len(set(titles)) == 1_000_000
    assert len(set(map(without_colors, titles))) == 1_000_000 - 4


@pytest.mark.parametrize("bundle", SHIPPED)
def test_a_browser_opens_a_bundle_of_this_size(bundle: str) -> None:
    files = SHIPPED[bundle].manifest.files
    assert len(SHIPPED[bundle].named_chunks) <= _MOST_CHUNKS
    assert len(files) <= _MOST_FILES
    assert sum(file.size for file in files) <= _MOST_BYTES


@pytest.mark.parametrize("bundle", SHIPPED)
def test_nothing_is_left_over_from_an_older_store(bundle: str) -> None:
    shipped = SHIPPED[bundle]
    elsewhere = CATALOG.named_chunks if shipped.updates else set[str]()
    assert shipped.stored_chunks == shipped.named_chunks - elsewhere


_SOLD: Final = ShippedProduct(
    id="NB-00002",
    department="Cell Phones & Accessories",
    brand="Qelvo",
    title="Qelvo Matte Anti-Glare Screen Protector | 3-Pack | Case Friendly",
    picture="/images/shield-check-1.svg",
)


@pytest.mark.parametrize(
    ("check", "changed"),
    [
        (brand_is_invented, _SOLD._replace(brand="Nike")),
        (title_is_made_of_our_words, _SOLD._replace(title=_SOLD.title[:-2])),
        (title_has_no_clipped_word, _SOLD._replace(title=f"{_SOLD.title} | Blk")),
        (picture_fits_the_shelf, _SOLD._replace(picture="/images/no-such-picture.svg")),
        (id_is_ours, _SOLD._replace(id="100002")),
        (id_holds_no_marketplace_listing, _SOLD._replace(id="NB-B07Q6CKRQL")),
    ],
)
def test_each_check_can_fail(
    check: Callable[[ShippedProduct], bool], changed: ShippedProduct
) -> None:
    assert check(_SOLD)
    assert not check(changed)


def test_a_brand_on_a_picture_is_noticed() -> None:
    drawing = '<svg aria-label="QELVO mouse"><g data-icon="mouse"/></svg>'
    assert _read_picture(drawing) == _Picture("mouse", frozenset({"Qelvo"}))
