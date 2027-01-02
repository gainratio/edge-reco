"""Tests for the deterministic, license-clean product pictures."""

from __future__ import annotations

import re

import pytest
from defusedxml.minidom import parseString

from edgereco.catalog.models import Product
from edgereco.catalog.product_icons import icon_body
from edgereco.catalog.product_image import (
    TINTS,
    Card,
    ImageMode,
    card_for,
    image_relpath,
    local_image_url,
    localize_catalog,
    render_card,
)
from edgereco.catalog.synthetic import load_vocab


def _headphones(number: int = 1) -> Product:
    return Product(
        id=f"NB-{number:05d}",
        title="Vantrel Foldable Headphones",
        category="Electronics",
        subcategories=["Headphones, Earbuds & Accessories", "Over-Ear Headphones"],
        brand="Vantrel",
    )


def _jsonl(*products: Product) -> str:
    return "".join(f"{product.model_dump_json()}\n" for product in products)


def _image_urls(jsonl: str) -> list[str]:
    return [Product.model_validate_json(line).image_url for line in jsonl.splitlines()]


def _backdrop(svg: str) -> list[str]:
    return re.findall(r'stop-color="([^"]+)"', svg)


def test_local_image_url_is_root_relative() -> None:
    # The frontend's isLocalImage() only trusts root-relative, same-origin paths.
    assert local_image_url("headphones-1") == "/images/headphones-1.svg"


def test_image_relpath_is_bundle_relative() -> None:
    assert image_relpath("headphones-1") == "images/headphones-1.svg"


@pytest.mark.parametrize("bad_name", ["../etc/passwd", "a/b", "a\\b", "", "a b"])
def test_rejects_unsafe_names(bad_name: str) -> None:
    with pytest.raises(ValueError, match="unsafe image name"):
        image_relpath(bad_name)
    with pytest.raises(ValueError, match="unsafe image name"):
        local_image_url(bad_name)


def test_a_card_draws_the_icon_of_the_product_shelf() -> None:
    card = card_for(_headphones())
    assert card.icon == "headphones"
    svg = render_card(card)
    assert icon_body("headphones") in svg
    assert 'data-icon="headphones"' in svg


def test_a_card_says_nothing_about_one_product() -> None:
    # Many products share a card, so any brand or title on it would be wrong for most.
    svg = render_card(card_for(_headphones()))
    assert "<text" not in svg
    assert "Vantrel" not in svg
    assert 'aria-label="headphones"' in svg


def test_products_on_one_shelf_are_spread_over_every_tint() -> None:
    cards = [card_for(_headphones(number)) for number in range(1, 301)]
    shares = [sum(card.tint == tint for card in cards) / len(cards) for tint in range(1, TINTS + 1)]
    assert sum(shares) == pytest.approx(1)
    assert min(shares) > 0.25


def test_each_tint_looks_different() -> None:
    backdrops = {tuple(_backdrop(render_card(Card("mouse", tint)))) for tint in range(1, TINTS + 1)}
    assert len(backdrops) == TINTS


def test_every_card_fits_in_a_signed_manifest() -> None:
    # The browser refuses more than 1,024 files; 64 are shards and 6 are settings and tables.
    icons = {
        shelf.icon
        for category in load_vocab().categories
        for shelf in (*category.leaves, *category.shelves)
    }
    assert len(icons) * TINTS + 64 + 6 <= 1024


def test_output_is_well_formed_svg() -> None:
    parsed = parseString(render_card(Card("headphones", 1)))  # raises on malformed XML
    assert parsed.documentElement.tagName == "svg"
    assert parsed.documentElement.getAttribute("xmlns") == "http://www.w3.org/2000/svg"


def test_card_stays_small() -> None:
    # About 740 of these ship in the signed bundle.
    assert len(render_card(Card("headphones", 1)).encode("utf-8")) < 1400


def test_localizing_draws_one_card_for_many_products() -> None:
    products = [_headphones(number) for number in range(1, 301)]
    rewritten, cards = localize_catalog(_jsonl(*products))
    assert len(cards) == TINTS
    assert {url.removeprefix("/") for url in _image_urls(rewritten)} == set(cards)
    assert all(svg.startswith(b"<svg") for svg in cards.values())


def test_localizing_twice_changes_nothing() -> None:
    once, cards = localize_catalog(_jsonl(_headphones()))
    assert localize_catalog(once) == (once, cards)


def test_a_staged_photo_is_kept_and_gets_no_card() -> None:
    rewritten, cards = localize_catalog(_jsonl(_headphones()), {"NB-00001": "jpg"})
    assert _image_urls(rewritten) == ["/images/NB-00001.jpg"]
    assert cards == {}


def test_localize_catalog_remote_mode_is_noop() -> None:
    raw = _jsonl(_headphones().model_copy(update={"image_url": "https://example.com/a.jpg"}))
    assert localize_catalog(raw, mode=ImageMode.REMOTE) == (raw, {})


def test_localize_catalog_no_images_keeps_local_urls_but_omits_cards() -> None:
    rewritten, cards = localize_catalog(_jsonl(_headphones()), mode=ImageMode.LOCAL_NO_IMAGES)
    assert cards == {}
    assert _image_urls(rewritten) == [local_image_url(card_for(_headphones()).name)]
