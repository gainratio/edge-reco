"""Deterministic generator for the synthetic Nimbus demo catalog (MIT, owned outright).

Every product is assembled from committed vocabulary (``synthetic_vocab.json``):
invented brands, product names, details and feature sentences written for this repo,
placed on plain descriptive category paths. No external data, no network, no model calls.

The store has 100,000 products. The first 720 sit on the vocabulary's ``leaves``: they
came first and are kept exactly as they were. The rest are dealt out evenly over its
``shelves``. Colors, sizes and packs are added later, when the bundle is built.

Determinism does not depend on ``random``: every choice is a SHA-256 of
``(seed, product key, field)``, so the same seed yields byte-identical output on any
Python version or platform. The output columns match
``catalog.preprocessor.scraped_row_to_product``, so ``edgereco build-catalog``
consumes it unchanged.
"""

from __future__ import annotations

import csv
import hashlib
import io
import math
from collections.abc import Iterable, Iterator, Mapping, Sequence
from importlib import resources
from itertools import chain, count, islice
from typing import Final, NamedTuple

from pydantic import BaseModel, ConfigDict

from edgereco.catalog.preprocessor import BREADCRUMB_SEP

DEFAULT_SEED: Final = 20260926
#: Products in the store, before colors, sizes and packs.
STORE_PRODUCTS: Final = 100_000
#: How many of them ``examples/source/catalog.csv`` holds, for the tests and the browser
#: engine's small bundle: the first 720, then twelve from each of the 360 shelves.
SAMPLE_PRODUCTS: Final = 5_040
BREADCRUMB_JOIN: Final = f" {BREADCRUMB_SEP} "
CSV_COLUMNS: Final = (
    "asin",
    "title",
    "about_item",
    "breadcrumbs",
    "brand_name",
    "price_value",
    "rating_stars",
    "rating_count",
    "recent_purchases",
    "all_images",
    "product_url",
)
#: Shelf features per product; one category-wide feature is appended after them.
FEATURES_PER_PRODUCT: Final = 4
#: Freshness is a recency rank in days since 2000-01-01 (2020-01-01 .. 2023-09-01).
FRESH_DAYS: Final = (7305, 8644)
#: Separates title parts. Not a comma: the keyword index splits on whitespace only, so
#: "Boot, Black" would index "boot," and a search for "boot" would never match it.
TITLE_SEP: Final = " | "
#: Brands a leaf draws from: a small window of the category's pool.
BRANDS_PER_LEAF: Final = 3
#: Brands on one shelf: about 23 products each, so no shelf looks like one maker's.
BRANDS_PER_SHELF: Final = 12
#: Stepping by this share of a cycle spreads any run of steps evenly around it.
GOLDEN_RATIO: Final = 0.618034


class _Frozen(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class Leaf(_Frozen):
    """One shelf of the first 720 products: a category path plus the words they are made of."""

    path: tuple[str, ...]
    icon: str
    count: int
    price: tuple[float, float]
    nouns: tuple[str, ...]
    variants: tuple[tuple[str, ...], ...]
    features: tuple[str, ...]


class Shelf(_Frozen):
    """One shelf of the products after them.

    The first of the two ``details`` lists kinds from cheapest to dearest, so it also sets
    the price. ``options`` names the set of colors, sizes or packs its products come in.
    """

    path: tuple[str, ...]
    icon: str
    price: tuple[float, float]
    options: str
    names: tuple[str, ...]
    details: tuple[tuple[str, ...], tuple[str, ...]]
    features: tuple[str, ...]


class Category(_Frozen):
    """A department. ``brands`` sell on its leaves, ``shelf_brands`` on its shelves."""

    name: str
    brands: tuple[str, ...]
    generic_features: tuple[str, ...]
    leaves: tuple[Leaf, ...]
    shelf_brands: tuple[str, ...]
    shelves: tuple[Shelf, ...]


class Vocab(_Frozen):
    """The whole committed vocabulary. An option's number multiplies the product's price."""

    about: str
    options: Mapping[str, Mapping[str, float]]
    categories: tuple[Category, ...]


class CatalogRow(_Frozen):
    """One output csv row, in the schema ``build-catalog`` reads."""

    asin: str
    title: str
    about_item: str
    breadcrumbs: str
    brand_name: str
    price_value: str
    rating_stars: str
    rating_count: str
    recent_purchases: str
    all_images: str
    product_url: str


class _Slot(NamedTuple):
    """Where one of the first 720 sits: its category, leaf and position on that leaf."""

    category: Category
    leaf_index: int
    ordinal: int


class _Item(NamedTuple):
    """A product that has no number yet. ``key`` names it in every hash."""

    key: tuple[object, ...]
    category: Category
    shelf: Leaf | Shelf
    brand: str
    title: str
    price: str


def load_vocab() -> Vocab:
    """Read and validate the committed vocabulary file."""
    raw = resources.files("edgereco.catalog").joinpath("synthetic_vocab.json").read_text("utf-8")
    return Vocab.model_validate_json(raw)


def _unit(seed: int, *key: object) -> float:
    """A uniform number in [0, 1) derived only from the seed and the key."""
    digest = hashlib.sha256(repr((seed, *key)).encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") / 2**64


def _pick(options: Sequence[str], seed: int, *key: object) -> str:
    return options[int(_unit(seed, *key) * len(options))]


def _ordered(options: Sequence[str], seed: int, *key: object) -> list[str]:
    """A seeded permutation of ``options`` (sort by a per-item hash)."""
    return sorted(options, key=lambda item: _unit(seed, *key, item))


def _window(pool: Sequence[str], start: int, size: int) -> list[str]:
    """``size`` neighbours from ``pool``, going round its end."""
    return [pool[(start + k) % len(pool)] for k in range(size)]


def _leaf_brand(slot: _Slot, seed: int) -> str:
    """A brand from the window that belongs to this product's AISLE (first subcategory).

    Leaves in one aisle share brands (one maker sells massagers and heat wraps); other
    aisles start further along the pool, so a single brand does not tie a massager to
    reading glasses and pull unrelated products into "Recommended for you".
    """
    category, leaf_index, ordinal = slot
    aisles = list(dict.fromkeys(leaf.path[0] for leaf in category.leaves))
    start = aisles.index(category.leaves[leaf_index].path[0]) * BRANDS_PER_LEAF
    window = _window(category.brands, start, BRANDS_PER_LEAF)
    return _pick(window, seed, category.name, leaf_index, ordinal, "brand")


def _cycled(options: Sequence[str], step: int, seed: int, *key: object) -> str:
    """Walk ``options`` from a seeded offset, so a shelf's products spread across them."""
    return options[(step + int(_unit(seed, *key) * len(options))) % len(options)]


def _leaf_title(slot: _Slot, seed: int, salt: int) -> str:
    """Brand, noun and one choice per variant group: "Acme Mouse | Silent Click".

    The noun and the first variant are walked in order (every noun/first-variant pair
    appears before any repeats) so one shelf does not fill with near-duplicates; the
    remaining variants are hashed. ``salt`` re-rolls only on a whole-title collision.
    """
    category, leaf_index, ordinal = slot
    leaf, key = category.leaves[leaf_index], (category.name, leaf_index)
    noun = _cycled(leaf.nouns, ordinal, seed, *key, "noun")
    first = _cycled(leaf.variants[0], ordinal // len(leaf.nouns), seed, *key, "v0")
    rest = [
        _pick(group, seed, *key, ordinal, salt, "variant", i)
        for i, group in enumerate(leaf.variants[1:], start=1)
    ]
    return TITLE_SEP.join([f"{_leaf_brand(slot, seed)} {noun}", first, *rest])


def _slots(vocab: Vocab) -> Iterator[_Slot]:
    return (
        _Slot(category, index, ordinal)
        for category in vocab.categories
        for index, leaf in enumerate(category.leaves)
        for ordinal in range(leaf.count)
    )


def _leaf_items(vocab: Vocab, seed: int) -> Iterator[_Item]:
    """The first 720 products. A title already taken is rolled again."""
    taken: set[str] = set()
    for slot in _slots(vocab):
        rolls = (_leaf_title(slot, seed, salt) for salt in count())
        title = next(roll for roll in rolls if roll not in taken)
        taken.add(title)
        key = (slot.category.name, slot.leaf_index, slot.ordinal)
        leaf = slot.category.leaves[slot.leaf_index]
        price = _price(leaf.price, _unit(seed, *key, "price"))
        yield _Item(key, slot.category, leaf, _leaf_brand(slot, seed), title, price)


def _shelf_brands(category: Category, index: int) -> list[str]:
    """The brands on one shelf. Neighbouring shelves share most of theirs, so a shopper who
    likes a brand is shown related products and not ones from across the department."""
    pool = category.shelf_brands
    return _window(pool, index * len(pool) // len(category.shelves), BRANDS_PER_SHELF)


def _stride(ways: int) -> int:
    """A step that shares no factor with ``ways``, so that stepping round them lands on
    every one before it comes back to the first."""
    return next(step for step in count(int(ways * GOLDEN_RATIO)) if math.gcd(step, ways) == 1)


def _combination(
    groups: Sequence[Sequence[str]], nth: int, seed: int, place: tuple[str, ...]
) -> list[str]:
    """The ``nth`` way to take one word from every group, never the same way twice."""
    ways = math.prod(len(group) for group in groups)
    if nth >= ways:
        raise ValueError(f"{BREADCRUMB_JOIN.join(place)} has words for only {ways} products")
    position = (int(_unit(seed, *place, "start") * ways) + nth * _stride(ways)) % ways
    words = []
    for group in groups:
        position, index = divmod(position, len(group))
        words.append(group[index])
    return words


def _shelf_item(category: Category, index: int, ordinal: int, seed: int) -> _Item:
    """One product of a shelf: a brand, a name, a kind that sets the price, and one more detail."""
    shelf = category.shelves[index]
    place, (kinds, extras) = (category.name, *shelf.path), shelf.details
    groups = (_shelf_brands(category, index), shelf.names, kinds, extras)
    brand, name, kind, extra = _combination(groups, ordinal, seed, place)
    key = (*place, ordinal)
    share = (kinds.index(kind) + _unit(seed, *key, "price")) / len(kinds)
    title = TITLE_SEP.join((f"{brand} {name}", kind, extra))
    return _Item(key, category, shelf, brand, title, _price(shelf.price, share))


def _shelf_items(vocab: Vocab, seed: int) -> Iterator[_Item]:
    """One product from each shelf in turn, so even a short run covers the whole store."""
    for ordinal in count():
        for category in vocab.categories:
            for index in range(len(category.shelves)):
                yield _shelf_item(category, index, ordinal, seed)


def _about(item: _Item, seed: int) -> str:
    chosen = _ordered(item.shelf.features, seed, *item.key, "features")[:FEATURES_PER_PRODUCT]
    generic = _pick(item.category.generic_features, seed, *item.key, "generic")
    return " ".join([*chosen, generic])


def _price(bounds: tuple[float, float], share: float) -> str:
    """A price that far along the shelf's range, ending in .99 like a real store."""
    low, high = bounds
    return f"{max(low, min(high, int(low + share * (high - low)) + 0.99)):.2f}"


def _stars(seed: int, *key: object) -> str:
    """Ratings cluster around 4.5, the way a curated store's do (3.9 .. 4.9)."""
    mean = (_unit(seed, *key, "s1") + _unit(seed, *key, "s2")) / 2
    return f"{3.9 + round(mean * 10) / 10:.1f}"


def _ratings(seed: int, *key: object) -> str:
    """Review counts are long-tailed: log-uniform between ~40 and ~60,000."""
    return str(int(40 * 1500 ** _unit(seed, *key, "count")))


def _row(item: _Item, seed: int, number: int) -> CatalogRow:
    low, high = FRESH_DAYS
    return CatalogRow(
        asin=f"NB-{number:05d}",
        title=item.title,
        about_item=_about(item, seed),
        breadcrumbs=BREADCRUMB_JOIN.join([item.category.name, *item.shelf.path]),
        brand_name=item.brand,
        price_value=item.price,
        rating_stars=_stars(seed, *item.key),
        rating_count=_ratings(seed, *item.key),
        recent_purchases=str(low + int(_unit(seed, *item.key, "fresh") * (high - low))),
        all_images="[]",
        product_url="",
    )


def generate_rows(seed: int = DEFAULT_SEED, vocab: Vocab | None = None) -> Iterator[CatalogRow]:
    """Every product in the store, made one at a time. Pure: no I/O besides the vocab."""
    source = vocab or load_vocab()
    items = chain(_leaf_items(source, seed), _shelf_items(source, seed))
    for number, item in enumerate(islice(items, STORE_PRODUCTS), start=1):
        yield _row(item, seed, number)


def render_csv(rows: Iterable[CatalogRow]) -> str:
    """The rows as csv text with ``\\n`` line endings (byte-stable across platforms)."""
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=CSV_COLUMNS, lineterminator="\n")
    writer.writeheader()
    writer.writerows(row.model_dump() for row in rows)
    return buffer.getvalue()
