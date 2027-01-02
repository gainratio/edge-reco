"""The demo catalog is generated: deterministic, owned outright, and free of real brands.

Every product is put together from committed vocabulary (``synthetic_vocab.json``) by
``edgereco.catalog.synthetic``. These tests pin what that promises: the same seed gives the
same bytes, the first 720 products never change, a million products all differ in more than
their color, every shelf is stocked evenly at prices that fit it, and no real brand is
anywhere in the vocabulary. They read the first 100,000 products; the whole million is
opened in the shipped files (``test_shipped_catalog_is_invented.py``).
"""

from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from collections.abc import Iterator
from hashlib import sha256
from importlib import resources
from itertools import islice, pairwise
from pathlib import Path
from typing import Final

import pytest
from tests.color_words import without_colors

from edgereco.catalog.preprocessor import scraped_row_to_product
from edgereco.catalog.synthetic import (
    BREADCRUMB_JOIN,
    CSV_COLUMNS,
    DEFAULT_SEED,
    SAMPLE_PRODUCTS,
    STORE_PRODUCTS,
    TITLE_SEP,
    CatalogRow,
    Category,
    Shelf,
    Vocab,
    first_rows,
    generate_rows,
    load_vocab,
    render_csv,
    shelf_rows,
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
#: Sizes of things to wear. They come as options of one product, never as products.
CLOTHING_SIZES: Final = re.compile(
    r"(\d?X+-?)?(Small|Medium|Large)|(Wide|Narrow) Fit|(Plus|Tall|Petite) Sizes?|Big and Tall"
)
#: The old dataset's id shape: a 10-character ASIN starting "B0".
ASIN: Final = re.compile(r"\bB0[0-9A-Z]{8}\b")
#: What people type into the search box of a store. Each must be in some product's name.
EVERYDAY_THINGS: Final = (
    "sofa",
    "couch",
    "mattress",
    "bed frame",
    "dining table",
    "coffee table",
    "nightstand",
    "tv stand",
    "bookshelf",
    "floor lamp",
    "mirror",
    "wall clock",
    "picture frame",
    "rug",
    "curtains",
    "pots and pans",
    "mixing bowls",
    "cutting board",
    "microwave",
    "mixer",
    "toaster",
    "trash can",
    "mop",
    "broom",
    "bath mat",
    "laundry basket",
    "steam iron",
    "polo shirt",
    "dress shirt",
    "pants",
    "jeans",
    "skirt",
    "scarf",
    "gloves",
    "bathrobe",
    "high heels",
    "flip flops",
    "handbag",
    "travel umbrella",
    "perfume",
    "lipstick",
    "deodorant",
    "hand soap",
    "baby wipes",
    "baby bottles",
    "filing cabinet",
    "shovel",
    "rake",
    "mountain bike",
    "skateboard",
    "tennis racket",
)
#: Products the relevance golden set's `negative` segment asserts are NOT in the store.
ABSENT_PRODUCTS: Final = ("treadmill", "ukulele", "trampoline", "toboggan")


@pytest.fixture(scope="module")
def store() -> list[CatalogRow]:
    """The first 100,000 products: 720, then some 275 from every shelf."""
    return list(islice(generate_rows(DEFAULT_SEED), 100_000))


def _shelves() -> Iterator[tuple[Category, Shelf]]:
    return ((category, shelf) for category in load_vocab().categories for shelf in category.shelves)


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
    assert len({row.asin for row in store}) == 100_000
    assert len({row.title for row in store}) == 100_000


def test_two_products_never_differ_only_in_their_last_word_group(store: list[CatalogRow]) -> None:
    """The last part of a name is its color, size or flavor. Brand, name, kind and detail
    must already make it a different product."""
    described = {row.title.rpartition(TITLE_SEP)[0] for row in store[720:]}
    assert len(described) == 100_000 - 720


def test_every_shelf_has_words_for_its_share_of_a_million() -> None:
    share = math.ceil((1_000_000 - 720) / 360)
    short = [
        shelf.path
        for category, shelf in _shelves()
        if math.prod(map(len, (category.shelf_brands, shelf.names, *shelf.details))) < share
    ]
    assert STORE_PRODUCTS == 1_000_000
    assert short == []


def test_a_color_is_never_all_that_tells_two_products_apart() -> None:
    for _, shelf in _shelves():
        for words in (shelf.names, *shelf.details):
            assert len(set(map(without_colors, words))) == len(words), shelf.path


def test_a_clothing_size_is_never_a_product() -> None:
    details = [(s.path, word) for _, s in _shelves() for group in s.details for word in group]
    assert [found for found in details if CLOTHING_SIZES.fullmatch(found[1])] == []


def test_a_shelf_generated_on_its_own_has_the_products_it_has_in_the_store(
    store: list[CatalogRow],
) -> None:
    """The store's files are built a few shelves at a time."""
    vocab = load_vocab()
    assert list(first_rows(vocab)) == store[:720]
    for index in (0, 7, 359):
        dealt = store[720 + index :: 360]
        assert list(islice(shelf_rows(vocab, index), len(dealt))) == dealt


def test_the_shelves_share_out_every_number_once() -> None:
    vocab = load_vocab()
    shares = [list(shelf_rows(vocab, index, products=1_085)) for index in range(360)]
    assert [len(share) for share in shares] == [2] * 5 + [1] * 355
    numbers = sorted(row.asin for share in shares for row in share)
    assert numbers == [f"NB-{number:05d}" for number in range(721, 1_086)]


def test_every_shelf_is_stocked_evenly(store: list[CatalogRow]) -> None:
    stocked = Counter(row.breadcrumbs for row in store[720:])
    assert len(stocked) == 360
    assert max(stocked.values()) - min(stocked.values()) <= 1


def test_the_sample_has_twelve_products_from_every_shelf(store: list[CatalogRow]) -> None:
    stocked = Counter(row.breadcrumbs for row in store[720:SAMPLE_PRODUCTS])
    assert SAMPLE_PRODUCTS == 5040
    assert len(stocked) == 360
    assert set(stocked.values()) == {12}


def test_the_store_has_twelve_departments(store: list[CatalogRow]) -> None:
    assert len({row.breadcrumbs.split(BREADCRUMB_JOIN)[0] for row in store}) == 12


@pytest.mark.parametrize("thing", EVERYDAY_THINGS)
def test_the_store_sells_what_people_look_for(thing: str) -> None:
    names = (f" {name.casefold()} " for _, shelf in _shelves() for name in shelf.names)
    assert any(f" {thing} " in name for name in names)


def test_shape_matches_the_build_pipeline(sample: str) -> None:
    assert tuple(sample.partition("\n")[0].split(",")) == CSV_COLUMNS


def test_rows_parse_into_plausible_products(store: list[CatalogRow]) -> None:
    for row in store[:SAMPLE_PRODUCTS]:
        product = scraped_row_to_product(
            row.model_dump(), pop_min=0, pop_max=1, fresh_min=0, fresh_max=1
        )
        assert product.price is not None
        assert 0.99 <= product.price <= 1_999.99
        assert 3.8 <= float(row.rating_stars) <= 4.9
        assert int(row.rating_count) >= 10
        assert product.description.count(":") >= 4  # "HEADER: sentence." bullets
        assert product.subcategories


def test_prices_stay_inside_each_shelf_range(store: list[CatalogRow]) -> None:
    def outside(rows: list[CatalogRow], ranges: dict[str, tuple[float, float]]) -> list[CatalogRow]:
        return [r for r in rows if not _within(float(r.price_value), ranges[r.breadcrumbs])]

    departments = load_vocab().categories
    leaves = {_crumbs(c, leaf.path): leaf.price for c in departments for leaf in c.leaves}
    shelves = {_crumbs(c, shelf.path): _price_range(shelf) for c, shelf in _shelves()}
    assert outside(store[:720], leaves) + outside(store[720:], shelves) == []


def _price_range(shelf: Shelf) -> tuple[float, float]:
    """A dearer option moves the price: a king sheet set costs more than a twin one."""
    factors = load_vocab().options[shelf.options].values()
    return shelf.price[0] * min(factors) - 1, shelf.price[1] * max(factors) + 1


def test_a_better_kind_never_costs_less(store: list[CatalogRow]) -> None:
    """A shelf lists its kinds from cheapest to dearest, and its prices follow."""
    prices: defaultdict[tuple[str, str, str], list[float]] = defaultdict(list)
    for row in store[720:]:
        _, kind, _, option = row.title.split(TITLE_SEP)
        prices[row.breadcrumbs, option, kind].append(float(row.price_value))
    for category, shelf in _shelves():
        for option in load_vocab().options[shelf.options]:
            crumbs = _crumbs(category, shelf.path)
            kinds = [prices[crumbs, option, kind] for kind in shelf.details[0]]
            sold = [group for group in kinds if group]
            assert all(max(cheap) <= min(dear) for cheap, dear in pairwise(sold)), shelf.path


def test_the_biggest_pack_of_small_things_costs_less_than_300_dollars() -> None:
    """A shelf's range is the price of one. Ten nose vents for $308 would look like a mistake."""
    biggest = max(load_vocab().options["pack sizes"].values())
    packs = {shelf.path: shelf.price[1] for _, shelf in _shelves() if shelf.options == "pack sizes"}
    assert {path: one * biggest for path, one in packs.items() if one * biggest >= 300} == {}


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


def test_no_option_repeats_a_detail_of_its_shelf() -> None:
    """ "Blue | Blue" would read like a mistake."""
    vocab = load_vocab()
    for _, shelf in _shelves():
        options = {label.casefold() for label in vocab.options[shelf.options]}
        described = {detail.casefold() for kind in shelf.details for detail in kind}
        assert not options & described, shelf.path


def test_every_option_set_is_used() -> None:
    assert {shelf.options for _, shelf in _shelves()} == set(load_vocab().options)


def _parts_of_names() -> list[str]:
    """Everything that may stand between two separators of a name, without its brand."""
    words = [part for _, s in _shelves() for part in (*s.names, *s.details[0], *s.details[1])]
    return words + [label for options in load_vocab().options.values() for label in options]


def test_no_part_of_a_name_carries_a_comma() -> None:
    """The keyword index splits on spaces only, so "Boot, Black" would hide "Boot"."""
    assert [part for part in _parts_of_names() if "," in part or "|" in part] == []


def test_a_hyphen_only_stands_before_a_number() -> None:
    """People type "2 pack" and "14 inch laptop". The browser's word index takes "2-Pack" for
    one word, which is neither "2" nor "pack". Ranges keep theirs: "0-3 Months", "5W-30"."""
    assert [part for part in _parts_of_names() if re.search(r"-\D", part)] == []


def test_a_shelf_offers_every_combination_once_and_then_refuses() -> None:
    """Running out of words must stop the build, not repeat a product."""
    rows = generate_rows(vocab=_one_shelf())
    assert len({row.title.rpartition(TITLE_SEP)[0] for row in islice(rows, 48)}) == 48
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
        details=(("Fine", "Bold"), ("Clear Cap", "Soft Grip")),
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
