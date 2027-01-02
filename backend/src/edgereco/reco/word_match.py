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
_APOSTROPHE_LOOK_ALIKE: Final = re.compile("[\u2018\u2019\u02bc\u00b4`]")


def fts_tokens(text: str) -> list[str]:
    """Split text into words exactly as the shipped keyword index (SQLite FTS5) does.

    It folds case and accents, and splits on anything but a letter, digit, hyphen or apostrophe.
    """
    letters = unicodedata.normalize("NFD", text)
    bare = "".join(c for c in letters if not unicodedata.category(c).startswith("M"))
    return _WORD.findall(bare.lower())


#: Words that do not tell products apart. First Lucene's default English stop words: "table
#: for outside" must not prefer a table fan to a patio table because its name says "for".
#: Then the words people ask with: "please show me the zager guitar" is about a guitar.
#: "Can" is not among them, because it is also a thing to buy ("trash can").
STOP_WORDS: Final = frozenset(
    fts_tokens(
        "a an and are as at be but by for if in into is it no not of on or such that the "
        "their then there these they this to was will with "
        "please show find get give buy want need looking like help recommend "
        "could would do does have what which where who how "
        "i i'm i'd me my we our you your some any"
    )
)


class WordMatch(NamedTuple):
    """What the words typed say about one product."""

    every_word: bool
    """Its name or brand holds each of them but stop words, and there is at least one."""

    whole_name: bool
    """They are the product's whole name, in order."""


def straight_apostrophes(text: str) -> str:
    """``text`` with the apostrophe a phone types, and its look-alikes, as the plain one."""
    return _APOSTROPHE_LOOK_ALIKE.sub("'", text)


def _remembered(text: str) -> list[str]:
    """The words of a name written from memory: "Kink-Free" and "kink free" are the same."""
    return fts_tokens(straight_apostrophes(text).replace("-", " "))


def match_words(query: str) -> Callable[[Product], WordMatch]:
    """Read ``query`` once, then ask of each product which of its words were typed."""
    typed = _remembered(query)
    words = set(typed) - STOP_WORDS

    def match(product: Product) -> WordMatch:
        name = _remembered(product.title)
        held = {*name, *_remembered(product.brand)}
        return WordMatch(every_word=bool(words) and words <= held, whole_name=name == typed)

    return match
