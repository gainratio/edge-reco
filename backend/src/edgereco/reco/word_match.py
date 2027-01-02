"""What counts as a word, and whether a shopper typed a product's whole name.

Names are compared as people write them. Mirrored in the browser port
(``frontend/packages/edgereco-browser/src/engine/wordMatch.ts``).
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from edgereco.catalog.models import Product

_WORD: Final = re.compile(r"(?:[^\W_]|['-])+")
#: SQLite folds the accents of Latin letters. Any other mark, like a Hindi vowel sign, ends a word.
_ACCENTED_LETTER: Final = re.compile("([a-z])[\u0300-\u0331]+")
_APOSTROPHE_LOOK_ALIKE: Final = re.compile("[\u2018\u2019\u02bc\u00b4`]")


def fts_tokens(text: str) -> list[str]:
    """Split text into words as the shipped keyword index (SQLite FTS5) does.

    It folds case and accents, and splits on anything but a letter, digit, hyphen or apostrophe.
    """
    apart = unicodedata.normalize("NFD", text.lower())
    return _WORD.findall(unicodedata.normalize("NFC", _ACCENTED_LETTER.sub(r"\1", apart)))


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
