"""Is what a shopper typed a product's whole name? Names are compared as people write them.

Mirrored in the browser port (``frontend/packages/edgereco-browser/src/engine/wordMatch.ts``).
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from edgereco.catalog.models import Product

_WORD: Final = re.compile(r"(?:[^\W_]|['-])+")
_APOSTROPHE_LOOK_ALIKE: Final = re.compile("[\u2018\u2019\u02bc\u00b4`]")


def fts_tokens(text: str) -> list[str]:
    """Split text into words exactly as the shipped keyword index (SQLite FTS5) does.

    It folds case and accents, and splits on anything but a letter, digit, hyphen or apostrophe.
    """
    letters = unicodedata.normalize("NFD", text)
    bare = "".join(c for c in letters if not unicodedata.category(c).startswith("M"))
    return _WORD.findall(bare.lower())


def straight_apostrophes(text: str) -> str:
    """``text`` with the apostrophe a phone types, and its look-alikes, as the plain one."""
    return _APOSTROPHE_LOOK_ALIKE.sub("'", text)


def _remembered(text: str) -> list[str]:
    """The words of a name written from memory: "Women's Kink-Free" and "womens kink free" agree."""
    plain = straight_apostrophes(text).replace("'", "").replace("-", " ").replace("&", " and ")
    return fts_tokens(plain)


def is_whole_name(query: str) -> Callable[[Product], bool]:
    """Read ``query`` once, then ask of each product whether that is its whole name, in order."""
    typed = _remembered(query)
    return lambda product: _remembered(product.title) == typed
