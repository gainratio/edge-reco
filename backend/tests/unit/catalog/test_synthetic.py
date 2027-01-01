"""The demo catalog is generated: deterministic, owned outright, and free of real brands.

Every product is put together from committed vocabulary (``synthetic_vocab.json``) by
``edgereco.catalog.synthetic``. These tests pin what that promises: the same seed gives the
same bytes, the first 720 products never change, no two products share a title, every shelf
is stocked evenly at prices that fit it, and no real brand is anywhere in the vocabulary.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from hashlib import sha256
from importlib import resources
from itertools import islice, pairwise
from pathlib import Path
from typing import Final

import pytest

from edgereco.catalog.preprocessor import scraped_row_to_product
from edgereco.catalog.synthetic import (
    BREADCRUMB_JOIN,
    CSV_COLUMNS,
    DEFAULT_SEED,
    SAMPLE_PRODUCTS,
    TITLE_SEP,
    CatalogRow,
    Category,
    Shelf,
    Vocab,
    generate_rows,
    load_vocab,
    render_csv,
)

COMMITTED_CSV: Final = Path(__file__).resolve().parents[3] / "examples/source/catalog.csv"
VOCABULARY: Final = (
    resources.files("edgereco.catalog").joinpath("synthetic_vocab.json").read_text("utf-8")
)

#: Unambiguous real brand and product-line names. Matched as whole words, anywhere.
DENY_ANYWHERE: Final = (
    "Amazon",
    "Kaggle",
    "McAuley",
    "Apple",
    "iPhone",
    "AirPods",
    "Samsung",
    "Galaxy",
    "Google",
    "Pixel",
    "Android",
    "Sony",
    "Bose",
    "JBL",
    "Anker",
    "Logitech",
    "Razer",
    "Nike",
    "Adidas",
    "Timberland",
    "Levi's",
    "Hanes",
    "Carhartt",
    "Colgate",
    "Oral-B",
    "Philips",
    "Dyson",
    "Cuisinart",
    "KitchenAid",
    "Pyrex",
    "Ziploc",
    "Rubbermaid",
    "Sharpie",
    "Post-it",
    "DeWalt",
    "Makita",
    "Black+Decker",
    "Purina",
    "Yeti",
    "Hydro Flask",
    "Coleman",
    "Garmin",
    "Fitbit",
    "Microsoft",
    "Lenovo",
    "Canon",
    "Nikon",
    "Fujifilm",
    "Instax",
    "Polaroid",
    "Arlo",
    "Wyze",
    "Cricut",
    "Crayola",
    "Prismacolor",
    "Fiskars",
    "Meguiar's",
    "Michelin",
    "Bosch",
    "Energizer",
    "Duracell",
    "Theragun",
    "mDesign",
)
#: Real brands that are also ordinary words ("key ring", "crest of a wave"). These
#: may appear in prose but never as a product's brand.
DENY_AS_BRAND: Final = ("Ring", "Nest", "Crest", "Pilot", "Scotch", "Stanley", "Kong", "Lodge")
#: The old dataset's id shape: a 10-character ASIN starting "B0".
ASIN: Final = re.compile(r"\bB0[0-9A-Z]{8}\b")
#: Products the relevance golden set's `negative` segment asserts are NOT in the store.
ABSENT_PRODUCTS: Final = ("treadmill", "ukulele", "trampoline", "toboggan")


@pytest.fixture(scope="module")
def store() -> list[CatalogRow]:
    """Every product, before colors, sizes and packs."""
    return list(generate_rows(DEFAULT_SEED))


@pytest.fixture(scope="module")
def sample(store: list[CatalogRow]) -> str:
    return render_csv(store[:SAMPLE_PRODUCTS])


def _digest(text: str) -> str:
    """Compared instead of the text: when 4 MB differ, pytest draws the diff for minutes."""
    return sha256(text.encode("utf-8")).hexdigest()


def _sample_digest(seed: int) -> str:
    return _digest(render_csv(islice(generate_rows(seed), SAMPLE_PRODUCTS)))


def test_same_seed_gives_byte_identical_output(sample: str) -> None:
    assert _sample_digest(DEFAULT_SEED) == _digest(sample)


def test_a_different_seed_gives_a_different_catalog(sample: str) -> None:
    assert _sample_digest(DEFAULT_SEED + 1) != _digest(sample)


def test_the_committed_csv_is_the_start_of_the_catalog(sample: str) -> None:
    """Hand edits to catalog.csv are drift; regenerate with scripts/generate_catalog.py."""
    assert _digest(COMMITTED_CSV.read_text(encoding="utf-8")) == _digest(sample)


def test_the_first_720_products_never_change(store: list[CatalogRow]) -> None:
    """Shoppers have these saved and the guides name them, so new words must not move them."""
    assert _digest(render_csv(store[:720])) == (
        "b870c4b0a0893255a6862bd9b5dc43746a51db57b9b737424e9a56ee9678a74b"
    )


def test_every_product_has_its_own_id_and_title(store: list[CatalogRow]) -> None:
    assert len(store) == 100_000
    assert len({row.asin for row in store}) == 100_000
    assert len({row.title for row in store}) == 100_000


def test_every_shelf_is_stocked_evenly(store: list[CatalogRow]) -> None:
    stocked = Counter(row.breadcrumbs for row in store[720:])
    assert len(stocked) == 360
    assert max(stocked.values()) - min(stocked.values()) <= 1


def test_the_sample_has_as_many_products_from_every_department(store: list[CatalogRow]) -> None:
    departments = Counter(row.breadcrumbs.split(BREADCRUMB_JOIN)[0] for row in store[:5040])
    assert SAMPLE_PRODUCTS == 5040
    assert len(departments) == 12
    assert set(departments.values()) == {420}


def test_shape_matches_the_build_pipeline(sample: str) -> None:
    assert tuple(sample.partition("\n")[0].split(",")) == CSV_COLUMNS


def test_rows_parse_into_plausible_products(store: list[CatalogRow]) -> None:
    for row in store[:SAMPLE_PRODUCTS]:
        product = scraped_row_to_product(
            row.model_dump(), pop_min=0, pop_max=1, fresh_min=0, fresh_max=1
        )
        assert product.price is not None
        assert 0.99 <= product.price <= 999.99
        assert 3.8 <= float(row.rating_stars) <= 4.9
        assert int(row.rating_count) >= 10
        assert product.description.count(":") >= 4  # "HEADER: sentence." bullets
        assert product.subcategories


def test_prices_stay_inside_each_shelf_range(store: list[CatalogRow]) -> None:
    def outside(rows: list[CatalogRow], ranges: dict[str, tuple[float, float]]) -> list[CatalogRow]:
        return [r for r in rows if not _within(float(r.price_value), ranges[r.breadcrumbs])]

    departments = load_vocab().categories
    leaves = {_crumbs(c, leaf.path): leaf.price for c in departments for leaf in c.leaves}
    shelves = {_crumbs(c, shelf.path): shelf.price for c in departments for shelf in c.shelves}
    assert outside(store[:720], leaves) + outside(store[720:], shelves) == []


def test_a_better_kind_never_costs_less(store: list[CatalogRow]) -> None:
    """A shelf lists its kinds from cheapest to dearest, and its prices follow."""
    prices: defaultdict[tuple[str, str], list[float]] = defaultdict(list)
    for row in store[720:]:
        kind = row.title.split(TITLE_SEP)[1]
        prices[row.breadcrumbs, kind].append(float(row.price_value))
    for category in load_vocab().categories:
        for shelf in category.shelves:
            kinds = [prices[_crumbs(category, shelf.path), kind] for kind in shelf.details[0]]
            assert all(max(cheap) <= min(dear) for cheap, dear in pairwise(kinds)), shelf.path


def _crumbs(category: Category, path: tuple[str, ...]) -> str:
    return BREADCRUMB_JOIN.join([category.name, *path])


def _within(price: float, bounds: tuple[float, float]) -> bool:
    return bounds[0] <= price <= bounds[1]


def test_no_brand_sells_in_two_departments() -> None:
    brands = Counter(
        "".join(brand.casefold().split())
        for category in load_vocab().categories
        for brand in (*category.brands, *category.shelf_brands)
    )
    assert len(brands) == 576
    assert set(brands.values()) == {1}


def test_every_shelf_sells_ten_options_it_does_not_already_describe() -> None:
    """ "Blue | Blue" would read like a mistake, and a shelf needs ten to fill the store."""
    vocab = load_vocab()
    for category in vocab.categories:
        for shelf in category.shelves:
            options = {label.casefold() for label in vocab.options[shelf.options]}
            described = {detail.casefold() for kind in shelf.details for detail in kind}
            assert len(options) >= 10, shelf.path
            assert not options & described, shelf.path


def test_every_option_set_is_used() -> None:
    vocab = load_vocab()
    used = {shelf.options for category in vocab.categories for shelf in category.shelves}
    assert used == set(vocab.options)


def test_no_title_word_carries_a_comma() -> None:
    """The keyword index splits on spaces only, so "Boot, Black" would hide "Boot"."""
    vocab = load_vocab()
    shelves = [shelf for category in vocab.categories for shelf in category.shelves]
    words = [word for s in shelves for word in (*s.names, *s.details[0], *s.details[1])]
    labels = [label for options in vocab.options.values() for label in options]
    assert [word for word in (*words, *labels) if "," in word or "|" in word] == []


def test_a_shelf_offers_every_combination_once_and_then_refuses() -> None:
    """Running out of words must stop the build, not repeat a product."""
    rows = generate_rows(vocab=_one_shelf())
    assert len({row.title for row in islice(rows, 48)}) == 48
    with pytest.raises(ValueError, match="Pens has words for only 48 products"):
        next(rows)


def _one_shelf() -> Vocab:
    """Twelve brands, one name and two kinds of two details: 48 different pens."""
    shelf = Shelf(
        path=("Pens",),
        icon="pen",
        price=(1.99, 9.99),
        options="colors",
        names=("Gel Pen",),
        details=(("Fine", "Bold"), ("Blue Ink", "Black Ink")),
        features=("SMOOTH: It writes.",),
    )
    office = Category(
        name="Office",
        brands=(),
        generic_features=("SUPPORT: We answer.",),
        leaves=(),
        shelf_brands=tuple(f"Brand{letter}" for letter in "ABCDEFGHIJKL"),
        shelves=(shelf,),
    )
    return Vocab(about="", options={"colors": {"Red": 1.0}}, categories=(office,))


@pytest.mark.parametrize("name", DENY_ANYWHERE)
def test_no_real_brand_name_appears_anywhere(name: str) -> None:
    assert not re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", VOCABULARY, re.IGNORECASE)


def test_no_brand_is_an_ordinary_word_real_brand(store: list[CatalogRow]) -> None:
    brands = {row.brand_name.casefold() for row in store}
    assert not brands & {b.casefold() for b in DENY_AS_BRAND}


def test_no_old_dataset_id_or_image_url_survives(sample: str) -> None:
    assert not ASIN.search(sample)
    assert "media-amazon" not in sample
    assert "amazon.com" not in sample.lower()


def test_golden_set_negatives_stay_absent() -> None:
    for word in ABSENT_PRODUCTS:
        assert word not in VOCABULARY.lower()


def test_denylist_guard_can_fail() -> None:
    """The brand guard is only evidence if a real brand makes it red."""
    poisoned = "id,title\nNB-00001,Timberland Waterproof Boot\n"
    assert re.search(r"(?<![\w-])Timberland(?![\w-])", poisoned, re.IGNORECASE)
    assert ASIN.search("B07Q6CKRQL")
