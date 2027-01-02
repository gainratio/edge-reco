"""Cut a product list into the files that a browser opens one at a time.

A store opens fast however long its list is. A shopper downloads the first file to browse, and
three more at most for a search. Products that mean similar things share a file, so those three
hold most of what the search is after. This needs no good categories, which many lists lack.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Iterator, Mapping, Sequence
from heapq import nlargest
from itertools import count
from typing import Final, NamedTuple

import numpy as np
from numpy.typing import NDArray

from edgereco.catalog.browser_limits import WHAT_FITS, ListTooLargeError
from edgereco.catalog.models import Product
from edgereco.catalog.sharded_bundle import (
    IVF_CENTROIDS_NAME,
    build_shard_sqlite,
    product_id_for_shard,
    shard_relpath,
)
from edgereco.catalog.sqlite_bundle import product_row

type Vectors = NDArray[np.float32]
type Rows = NDArray[np.int64]

#: How many products one file holds at most: 3 to 4 MB to download. In two lists of 100,000
#: products, the files that a search opens then hold 96 of every 100 of its ten best products.
#: With half as many products in each file, they hold 87 and 94.
SHARD_PRODUCTS: Final = 16_700
#: The browser finds a product's file by the two digits in its id, so there are 99 files at
#: most besides the first.
MOST_PRODUCTS: Final = 99 * SHARD_PRODUCTS
#: How many products the first file holds of each department, and how many of the newest. The
#: page shows 24 of a department, and picks its rows of popular and new products from 50.
SHOWN: Final = 60
#: So many products are enough to tell in which direction a group differs most.
SAMPLE: Final = 50_000


class IndexedList(NamedTuple):
    """A product list, and a unit vector for each product, row by row."""

    products: Sequence[Product]
    vectors: Vectors


def split(listed: IndexedList) -> list[Rows]:
    """Which rows of the list go into which file. The first file is the one visitors browse."""
    products, vectors = listed
    if len(products) > MOST_PRODUCTS:
        raise ListTooLargeError(
            f"{len(products):,} products are too many for a shopper's browser, which takes "
            f"{WHAT_FITS}"
        )
    everything = np.arange(len(products))
    if len(products) <= SHARD_PRODUCTS:
        return [everything]
    shown = _shown_first(products)
    return [shown, *_alike(np.setdiff1d(everything, shown), vectors)]


def _shown_first(products: Sequence[Product]) -> Rows:
    """What the page shows before a search: the most popular products of every department, and
    the newest of all. Where departments are very many, each one gets fewer."""
    rows = range(len(products))
    newest = nlargest(SHOWN, rows, key=lambda row: products[row].freshness_score)
    places: defaultdict[str, Iterator[int]] = defaultdict(count)
    popular = sorted(
        (next(places[products[row].category]), row)
        for row in sorted(rows, key=lambda row: -products[row].popularity_score)
    )
    best = [row for place, row in popular[: SHARD_PRODUCTS - SHOWN] if place < SHOWN]
    return np.unique([*newest, *best])


def _alike(rows: Rows, vectors: Vectors) -> Iterator[Rows]:
    """Cut a group across the direction in which it differs most, and each part again until it
    fits one file. All the files come out equally large."""
    files = math.ceil(len(rows) / SHARD_PRODUCTS)
    if files == 1:
        yield rows
        return
    sample = rows[:: max(1, len(rows) // SAMPLE)]
    ordered = rows[np.argsort(vectors[rows] @ _widest_direction(vectors[sample]), kind="stable")]
    cut = len(rows) * (files // 2) // files
    yield from _alike(ordered[:cut], vectors)
    yield from _alike(ordered[cut:], vectors)


def _widest_direction(vectors: Vectors) -> Vectors:
    """The first principal component: the direction in which these vectors differ most."""
    centered = vectors - vectors.mean(axis=0)
    _, directions = np.linalg.eigh(centered.T @ centered)
    return directions[:, -1]


def shipped_ids(products: Sequence[Product], parts: Sequence[Rows]) -> dict[str, str]:
    """What each product is called in the store, by its id in the list."""
    return {
        products[row].id: product_id_for_shard(products[row].id, number)
        for number, rows in enumerate(parts)
        for row in rows
    }


def shard_files(listed: IndexedList, parts: Sequence[Rows]) -> dict[str, bytes]:
    """Every file by its name in the store, and the router that sends a search to some of them."""
    counts = {**Counter(product.category for product in listed.products), "": len(listed.products)}
    shards = {
        shard_relpath(number): _shard(listed, number, rows, counts if number == 0 else None)
        for number, rows in enumerate(parts)
    }
    return {IVF_CENTROIDS_NAME: _router(listed.vectors, parts), **shards}


def _shard(listed: IndexedList, number: int, rows: Rows, counts: Mapping[str, int] | None) -> bytes:
    shipped = (
        listed.products[row].model_copy(
            update={"id": product_id_for_shard(listed.products[row].id, number)}
        )
        for row in rows
    )
    table = [product_row(rowid, product) for rowid, product in enumerate(shipped)]
    return build_shard_sqlite(table, listed.vectors[rows], global_counts=counts)


def _router(vectors: Vectors, parts: Sequence[Rows]) -> bytes:
    """The center of each file. Every search reads the first file, so its center is zero: no
    search is ever closest to it."""
    centers = np.stack([vectors[rows].mean(axis=0) for rows in parts])
    centers /= np.linalg.norm(centers, axis=1, keepdims=True)
    centers[0] = 0
    return centers.astype("<f4").tobytes()
