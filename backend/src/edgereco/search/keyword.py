"""BM25 keyword search over products, scored as the browser's index (SQLite FTS5) scores them.

The engine comes from EdgeProc (``edge-proc[localvec]``). This module adds what makes both
sides show the same page: which text of a product is searched, what counts as a word, and
the BM25 settings.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from edgeproc.localvec.searcher import KeywordSearcher as _EdgeProcKeywordSearcher
from rank_bm25 import BM25Okapi

from edgereco.reco.word_match import fts_tokens

if TYPE_CHECKING:
    from edgereco.catalog.models import Product

#: How soon a repeated word stops counting: what SQLite's bm25() uses (rank_bm25's own is 1.5).
_K1: Final = 1.2
#: How much a longer text counts against a product: what SQLite's bm25() uses.
_B: Final = 0.75
#: A word that most products hold counts for next to nothing in SQLite (rank_bm25's own is 0.25).
_EPSILON: Final = 1e-6


def _product_words(product: Product) -> list[str]:
    return fts_tokens(" ".join([product.title, product.category, *product.tags, product.brand]))


class KeywordSearcher:
    """Reco adapter over EdgeProc's BM25 searcher."""

    def __init__(self, inner: _EdgeProcKeywordSearcher) -> None:
        self._inner = inner

    @classmethod
    def build(cls, products: list[Product]) -> KeywordSearcher:
        words = [_product_words(p) for p in products] or [[""]]
        ids = [p.id for p in products]
        return cls(_EdgeProcKeywordSearcher(BM25Okapi(words, k1=_K1, b=_B, epsilon=_EPSILON), ids))

    def search(self, query: str, *, k: int = 10) -> list[tuple[str, float]]:
        return self._inner.search(" ".join(fts_tokens(query)), k=k)
