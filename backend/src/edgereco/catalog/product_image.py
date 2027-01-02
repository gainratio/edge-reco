"""Deterministic, license-clean product pictures baked into the signed bundle.

The Nimbus demo ships product images INSIDE the signed, offline catalog bundle.
Remote CDN images would leak every visitor's IP on page load and break the "one
signed file, then zero backend calls" promise, so they are drawn here as small SVG
cards: the Lucide icon for a shelf (``product_icons``) on one of a few pastel
backdrops. Every product on the shelf shares those cards, so a card never carries a
brand or a title: it would be wrong for all the others. Same card in -> byte-identical
SVG out (no timestamps, no randomness), so the bundle hash stays stable.

Seam: ``render_card`` is the single, swappable renderer, and ``localize_catalog`` is
the single place a catalog's images become local.
"""

from __future__ import annotations

import colorsys
import hashlib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from functools import cache
from typing import Final
from xml.sax.saxutils import quoteattr

from .models import Product
from .product_icons import icon_body, icon_for


class ImageMode(StrEnum):
    """How a published bundle expects product images to be served.

    ``LOCAL`` (the default) localizes every photo at build time and serves it from our
    own origin, so the deployed CSP can stay ``img-src 'self' data:`` and a page load
    makes ZERO third-party requests. ``REMOTE`` keeps the catalog's own CDN urls and
    requires the deployment to list those hosts in ``img-src`` — cheaper to build, but
    every visitor's IP reaches that CDN on page load.

    LOCAL is the default deliberately: the storefront's headline claim is that nothing
    leaves the browser, so the mode that preserves it is the one you get for free.
    """

    LOCAL = "local"
    LOCAL_NO_IMAGES = "local-no-images"
    REMOTE = "remote"


#: Backdrops per icon, so neighbours on one shelf do not all look the same. Every card is
#: a signed file, and ``@gainratio/browser`` stops at 1,024 of those (``MAX_SYNC_FILES``).
TINTS: Final = 3
_SAFE_NAME: Final = re.compile(r"^[A-Za-z0-9._-]+$")
#: Lucide draws on a 24x24 grid; 7.5x makes a 180 px icon inside the studio tile.
_ICON_SCALE: Final = 7.5
#: Centre of the studio object. The storefront grid crops the square card to a 4:3
#: frame and horizontal rails crop to ~1.8:1 (``object-fit: cover``), so the podium,
#: tile and icon all sit inside the y=145..455 safe band.
_CENTRE: Final = 294


@dataclass(frozen=True)
class Card:
    """One picture: a shelf's icon on backdrop number ``tint`` (1 to ``TINTS``)."""

    icon: str
    tint: int

    @property
    def name(self) -> str:
        """The card's file name, without the extension."""
        return f"{self.icon}-{self.tint}"


def card_for(product: Product) -> Card:
    """The card that shows this product: its shelf's icon, on a backdrop picked by its id."""
    return Card(icon_for(product).name, 1 + _digest(product.id) % TINTS)


def _digest(text: str) -> int:
    """A stable 16-bit number for ``text``."""
    return int.from_bytes(hashlib.sha256(text.encode("utf-8")).digest()[:2], "big")


def _require_safe_name(name: str) -> str:
    """Reject anything that could escape the ``images/`` dir or a URL path."""
    if not _SAFE_NAME.match(name):
        raise ValueError(f"unsafe image name: {name!r}")
    return name


def image_relpath(name: str, extension: str = "svg") -> str:
    """Bundle-relative path for a picture (staged + covered by the signature)."""
    return f"images/{_require_safe_name(name)}.{_require_safe_name(extension)}"


def local_image_url(name: str, extension: str = "svg") -> str:
    """Root-relative same-origin URL the SPA renders (passes ``isLocalImage``)."""
    return f"/{image_relpath(name, extension)}"


def _with_image_url(line: str, url: str) -> str:
    record = json.loads(line)
    record["image_url"] = url
    return json.dumps(record, ensure_ascii=False, separators=(",", ":"))


def localize_catalog(
    raw: str,
    staged: Mapping[str, str] | None = None,
    mode: ImageMode = ImageMode.LOCAL,
) -> tuple[str, dict[str, bytes]]:
    """Point every product's ``image_url`` at a local picture and draw the cards in use.

    ``staged`` maps a product id to the extension of a REAL photo the build already
    downloaded (``image_download``). Those keep their url and their bytes; every other
    product falls back to its shelf's card. So the real photo is the default and the
    card is the fallback, per product, with no build-wide failure mode.

    Returns the rewritten ``products.jsonl`` text plus ``{bundle relpath: bytes}`` for
    the cards this call rendered — staged photos are already on disk and are
    deliberately absent from that map so nothing overwrites them.

    Deterministic AND idempotent: an already-localized catalog re-renders to the
    same bytes (the url is derived from the product's shelf and id, never from its old
    value), so republishing never moves the bundle hash.

    Splits on ``\\n`` ONLY — never ``str.splitlines()``. ``ensure_ascii=False`` emits
    U+2028, U+2029 and U+0085 raw, and ``splitlines`` treats all three as line
    terminators: one of them in any product field and the producer would write a
    catalog it cannot re-read, breaking the idempotency claimed above. ``\\n`` is
    also exactly what the browser consumer splits on, so the two agree by
    construction rather than by luck.
    """
    if mode is ImageMode.REMOTE:
        # The catalog's own urls ARE the contract in this mode; rewriting them here is
        # what would silently strand the deployment on placeholders.
        return raw, {}
    rewritten, cards = _localize_records(raw, staged or {})
    if mode is ImageMode.LOCAL_NO_IMAGES:
        # Keep the local /images/<card>.svg urls but leave the files out of this bundle:
        # the deployer serves them from the static origin on demand.
        return rewritten, {}
    return rewritten, cards


def _localize_records(raw: str, staged: Mapping[str, str]) -> tuple[str, dict[str, bytes]]:
    """Rewrite every non-blank record and collect the cards they use."""
    cards: dict[str, bytes] = {}
    lines: list[str] = []
    for line in filter(str.strip, raw.split("\n")):
        product = Product.model_validate_json(line)
        if product.id in staged:
            url = local_image_url(product.id, staged[product.id])
        else:
            card = card_for(product)
            url = local_image_url(card.name)
            cards[image_relpath(card.name)] = render_card(card).encode("utf-8")
        lines.append(f"{_with_image_url(line, url)}\n")
    return "".join(lines), cards


def _hex(hue: float, lightness: float, saturation: float) -> str:
    red, green, blue = colorsys.hls_to_rgb(hue % 1.0, lightness, saturation)
    return f"#{round(red * 255):02x}{round(green * 255):02x}{round(blue * 255):02x}"


def _colors(card: Card) -> tuple[str, str, str, str]:
    """(light stop, deep stop, accent glow, deep ink): a hue from the icon's name, then
    steps of an equal share of the color wheel, so one icon's tints never look alike."""
    hue = _digest(card.icon) / 2**16 + card.tint / TINTS
    return (
        _hex(hue, 0.95, 0.72),
        _hex(hue + 0.06, 0.83, 0.58),
        _hex(hue + 0.02, 0.62, 0.68),
        _hex(hue, 0.24, 0.62),
    )


@cache
def render_card(card: Card) -> str:
    """Render one deterministic, self-contained studio-lit SVG card.

    A studio backdrop, an elevated podium tile, and the shelf's Lucide icon on it.
    """
    light, deep, accent, ink = _colors(card)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" '
        f'height="600" role="img" aria-label={quoteattr(card.icon.replace("-", " "))}>'
        f"{_backdrop(light, deep, accent, ink)}{_icon(card.icon, ink)}</svg>"
    )


def _backdrop(light: str, deep: str, accent: str, ink: str) -> str:
    return (
        '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">'
        f'<stop offset="0" stop-color="{light}"/><stop offset="1" stop-color="{deep}"/>'
        '</linearGradient></defs><rect width="600" height="600" fill="url(#bg)"/>'
        f'<ellipse cx="300" cy="438" rx="128" ry="15" fill="{ink}" fill-opacity=".16"/>'
        '<rect x="168" y="162" width="264" height="264" rx="46" fill="#fff" '
        f'fill-opacity=".92" stroke="{deep}" stroke-width="2"/>'
        f'<circle cx="300" cy="{_CENTRE}" r="80" fill="{accent}" fill-opacity=".18"/>'
    )


def _icon(name: str, ink: str) -> str:
    return (
        f'<g data-icon="{name}" '
        f'transform="translate(300 {_CENTRE}) scale({_ICON_SCALE}) translate(-12 -12)" '
        f'fill="none" stroke="{ink}" stroke-width="1.75" '
        f'stroke-linecap="round" stroke-linejoin="round">{icon_body(name)}</g>'
    )
