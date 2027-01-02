"""The pictures we ship are signed, served, and drawn by today's renderer.

Every product points at one of a small set of shared cards. A card missing from the signed
bundle or from the folder the site serves is a broken tile; a card that differs between the
two is art the signature does not cover.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from tests.committed_bundles import CATALOG, PUBLIC_IMAGES

from edgereco.catalog.product_image import Card, render_card


def _signed() -> dict[str, str]:
    """Every picture in the signed bundle, by path, with its hash."""
    files = CATALOG.manifest.files
    return {file.path: file.file_sha256 for file in files if file.path.startswith("images/")}


def _drawn_today(path: str) -> bytes:
    icon, _, tint = Path(path).stem.rpartition("-")
    return render_card(Card(icon, int(tint))).encode("utf-8")


def test_the_bundle_signs_the_pictures_its_products_use_and_no_others() -> None:
    used = {
        url for db in CATALOG.databases for (url,) in db.query("SELECT image_url FROM products")
    }
    assert used == {f"/{path}" for path in _signed()}


def test_the_site_serves_exactly_the_signed_pictures() -> None:
    served = {
        f"images/{file.name}": hashlib.sha256(file.read_bytes()).hexdigest()
        for file in PUBLIC_IMAGES.iterdir()
    }
    assert served == _signed()


def test_the_signed_pictures_are_what_the_renderer_draws_today() -> None:
    assert [path for path in _signed() if CATALOG.read(path) != _drawn_today(path)] == []
