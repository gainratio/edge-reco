"""Which picture a product card shows: a Lucide icon chosen by the product's shelf.

A card that shows a monogram reads as a missing photo. A card that shows a pair of
headphones reads as headphones. The vocabulary names an icon for every shelf; here
``icon_for`` looks up the one for a product's category and subcategory path, and
``icon_body`` returns that icon's drawing so the card renderer can splice it in.

The icon drawings are vendored in ``lucide_icons.json`` (only the icons in use) by
``scripts/vendor_lucide_icons.py``, which downloads the pinned ``lucide-static``
release and checks its npm integrity hash first. Lucide is ISC licensed (a few icons
are MIT, from Feather); the notice is in the repo's NOTICE.

Lookup order, most specific first:

1. each subcategory, deepest first, within the product's own department (an
   ultrasonic repeller is for mice in one department and for deer in another);
2. the product's top-level category (``CATEGORY_ICONS``);
3. ``GENERIC_ICON``.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from functools import cache
from importlib import resources
from types import MappingProxyType
from typing import Final

from .models import Product
from .synthetic import load_vocab

ICON_PACKAGE: Final = "lucide-static"
ICON_VERSION: Final = "1.48.0"
ICON_LICENSE: Final = "ISC"
ICON_SOURCE: Final = f"{ICON_PACKAGE}@{ICON_VERSION} ({ICON_LICENSE})"
ICON_FILE: Final = "lucide_icons.json"
GENERIC_ICON: Final = "package"


class IconTier(StrEnum):
    """How specific the chosen icon is. Coverage tests demand ``LEAF`` everywhere."""

    LEAF = "leaf"
    CATEGORY = "category"
    GENERIC = "generic"


@dataclass(frozen=True)
class IconChoice:
    """The icon a product gets and how it was reached."""

    name: str
    tier: IconTier


#: Top-level department -> the icon for a product on a shelf the vocabulary does not have.
CATEGORY_ICONS: Final = MappingProxyType(
    {
        "Arts, Crafts & Sewing": "palette",
        "Automotive": "car",
        "Cell Phones & Accessories": "smartphone",
        "Clothing, Shoes & Jewelry": "shirt",
        "Electronics": "monitor-smartphone",
        "Health & Household": "heart-pulse",
        "Home & Kitchen": "sofa",
        "Office Products": "briefcase",
        "Patio, Lawn & Garden": "sprout",
        "Pet Supplies": "paw-print",
        "Sports & Outdoors": "trophy",
        "Tools & Home Improvement": "toolbox",
    }
)


def _key(text: str) -> str:
    return text.strip().lower()


@cache
def _shelf_icons() -> Mapping[tuple[str, str], str]:
    """(department, shelf) -> the icon the vocabulary names for it."""
    return MappingProxyType(
        {
            (_key(category.name), _key(shelf.path[-1])): shelf.icon
            for category in load_vocab().categories
            for shelf in (*category.leaves, *category.shelves)
        }
    )


def _shelf_icon(product: Product) -> str | None:
    """The icon for the deepest shelf we know, or None if we know none of them."""
    shelves = ((_key(product.category), _key(name)) for name in reversed(product.subcategories))
    return next((_shelf_icons()[shelf] for shelf in shelves if shelf in _shelf_icons()), None)


def icon_for(product: Product) -> IconChoice:
    """The most specific icon for a product's shelf (see the module docstring)."""
    shelf = _shelf_icon(product)
    if shelf is not None:
        return IconChoice(shelf, IconTier.LEAF)
    fallback = CATEGORY_ICONS.get(product.category.strip())
    if fallback is not None:
        return IconChoice(fallback, IconTier.CATEGORY)
    return IconChoice(GENERIC_ICON, IconTier.GENERIC)


def referenced_icon_names() -> frozenset[str]:
    """Every icon ``icon_for`` can return: exactly what must be vendored."""
    return frozenset({GENERIC_ICON, *CATEGORY_ICONS.values(), *_shelf_icons().values()})


@cache
def _vendored() -> MappingProxyType[str, str]:
    raw = resources.files("edgereco.catalog").joinpath(ICON_FILE).read_text("utf-8")
    icons: dict[str, str] = json.loads(raw)["icons"]
    return MappingProxyType(icons)


def vendored_icon_names() -> frozenset[str]:
    """Names of the icons shipped in ``lucide_icons.json``."""
    return frozenset(_vendored())


def icon_body(name: str) -> str:
    """The icon's inner SVG elements, drawn on Lucide's 24x24 stroke grid."""
    try:
        return _vendored()[name]
    except KeyError:
        raise KeyError(
            f"icon {name!r} is not vendored; run scripts/vendor_lucide_icons.py"
        ) from None
