"""Does a product hold the words a shopper typed? The ranking signal neither fused list carries.

Mirrored in the browser port (``frontend/packages/edgereco-browser/src/engine/wordMatch.ts``).
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from typing import TYPE_CHECKING, Final, NamedTuple

if TYPE_CHECKING:
    from edgereco.catalog.models import Product

_WORD: Final = re.compile(r"(?:[^\W_]|['-])+")


class WordMatch(NamedTuple):
    """What the words typed say about one product."""

    every_word: bool
    """The product's indexed text holds all of them, and there are at least two."""

    whole_name: bool
    """They are the product's whole name, in order."""


def fts_tokens(text: str) -> list[str]:
    """Split text into words exactly as the shipped keyword index (SQLite FTS5) does.

    It folds case and accents, and splits on anything but a letter, digit, hyphen or apostrophe.
    """
    letters = unicodedata.normalize("NFD", text)
    bare = "".join(c for c in letters if not unicodedata.category(c).startswith("M"))
    return _WORD.findall(bare.lower())


def match_words(query: str) -> Callable[[Product], WordMatch]:
    """Read ``query`` once, then ask of each product which of its words were typed."""
    typed = fts_tokens(query)
    words = set(typed)

    def match(product: Product) -> WordMatch:
        indexed = " ".join([product.title, product.category, *product.tags, product.brand])
        return WordMatch(
            every_word=len(words) > 1 and words.issubset(fts_tokens(indexed)),
            whole_name=fts_tokens(product.title) == typed,
        )

    return match
