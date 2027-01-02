"""Build ``shard_words.bin``: how many of each shard's products hold each word.

Meaning alone sends a product's exact name to the wrong shard, because thousands of
products look alike. With this table the browser can also ask which shards hold the words
typed, and open those (GlOSS, Gravano et al. 1999: ``engine/shardWords.ts`` does the scoring).

The file is a grid with a row per word and a column per shard::

    the words, sorted, as UTF-8 joined by newlines
    one zero byte
    one byte per word per shard, row by row

A cell is 0 when no product in the shard holds the word, otherwise ``8 * log2(2 * products)``
rounded. A common word therefore costs the same row as a rare one, and the browser multiplies
fractions by adding bytes. The first word is empty: every product holds it, so its row counts
the products in each shard.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from contextlib import closing
from typing import Final

import numpy as np
from numpy.typing import NDArray

SHARD_WORDS_NAME: Final[str] = "shard_words.bin"

# Eight steps per doubling keep a count within 5% of the truth, and one byte still reaches
# two billion products. The browser only adds cells up, so it never needs this number.
_STEPS_PER_DOUBLING: Final[int] = 8

# What a missing word counts as. It must lose to one product without ruling the shard out:
# a name can carry a word its own shard never saw, such as a typing mistake.
_ABSENT_PRODUCTS: Final[float] = 0.5


def _products_per_word(shard: bytes) -> dict[str, int]:
    """Read the shard's own keyword index, so its splitter is the only one that counts."""
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(shard)
        db.execute("CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, products_fts, row)")
        everything = db.execute("SELECT '', count(*) FROM products")
        return dict([*everything, *db.execute("SELECT term, doc FROM temp.words")])


def build_shard_words(shards: Iterable[bytes]) -> bytes:
    """Return the bytes of ``shard_words.bin`` for shard databases given in shard order."""
    held = [_products_per_word(shard) for shard in shards]
    words = sorted(set().union(*held))
    products = np.array([[shard.get(word, 0) for shard in held] for word in words])
    doublings = np.log2(np.maximum(products, _ABSENT_PRODUCTS) / _ABSENT_PRODUCTS)
    cells: NDArray[np.uint8] = np.rint(_STEPS_PER_DOUBLING * doublings).astype(np.uint8)
    return "\n".join(words).encode() + b"\0" + cells.tobytes()
