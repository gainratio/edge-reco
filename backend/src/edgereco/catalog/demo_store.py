"""The demo store's files: 1,000,000 generated products in 61 shards.

Shard 0 holds the 720 products a visitor can browse, with their descriptions. Each of the
other 60 holds six neighboring shelves of the vocabulary, some 16,650 products that a
visitor finds by searching. Related shelves are neighbors, so a search for boots opens the
shard with all the shoes in it and has no need of most others.
"""

from __future__ import annotations

import math
import sqlite3
from collections import Counter
from collections.abc import Iterable, Mapping
from contextlib import closing
from functools import partial
from itertools import chain
from pathlib import Path
from typing import Final, NamedTuple, Protocol

import numpy as np
from edgeproc.bundles.sqlite import canonicalize_sqlite
from numpy.typing import NDArray

from edgereco.catalog.models import Product
from edgereco.catalog.preprocessor import compute_scraped_popularity_raw, scraped_row_to_product
from edgereco.catalog.product_image import (
    Card,
    card_for,
    image_relpath,
    local_image_url,
    render_card,
)
from edgereco.catalog.sharded_bundle import (
    IVF_CENTROIDS_NAME,
    SHARDS_SUBDIR,
    build_shard_sqlite,
    product_id_for_shard,
    shard_relpath,
)
from edgereco.catalog.synthetic import (
    FRESH_DAYS,
    REVIEWS,
    STARS,
    STORE_PRODUCTS,
    TITLE_SEP,
    CatalogRow,
    Vocab,
    first_rows,
    shelf_rows,
)
from edgereco.catalog.turboquant import build_rotation_matrix
from edgereco.reco.cooccurrence import cooccurrence_from_log

type Vectors = NDArray[np.float32]

#: The store's name in every signed bundle. It outlives the products it was named after: the
#: browser of a returning visitor refuses a release that goes by another name.
CATALOG_ID: Final = "amazon-demo"
#: Neighboring shelves that ship in one file. Six make a file of about 1.3 MB to download.
SHELVES_PER_SHARD: Final = 6
#: How much of a stored vector comes from the product's own full name: a third.
#:
#: A stored vector is 384 numbers long. The first two thirds are those of the product's kind,
#: "Travel Mug | 12 oz | Leakproof Lid", which is its name without the brand and the color.
#: The last third is that of its full name. Forty brands make that kind of mug, and because
#: their vectors begin with the same bytes, the compressor stores those bytes once. That is
#: what fits a million products into 76 MB; with a whole vector each they would take 122 MB.
#: Search is no worse for it: what people type mostly names a kind of product, and the last
#: third still tells the brands apart.
OWN_SHARE: Final = 1 / 3
#: Scores are rounded to this many steps, which leaves most of their eight bytes zero for the
#: compressor. It moves the score of a search result by less than 0.0003.
SCORE_STEPS: Final = 1024
#: The update that returning visitors download takes a fifth off the first four products.
SALE_PRODUCTS: Final = 4
SALE_PRICE: Final = 0.8

_to_product = partial(
    scraped_row_to_product,
    pop_min=compute_scraped_popularity_raw(STARS[0], REVIEWS[0]),
    pop_max=compute_scraped_popularity_raw(STARS[1], REVIEWS[1]),
    fresh_min=FRESH_DAYS[0],
    fresh_max=FRESH_DAYS[1],
)


class Encoder(Protocol):
    """Turns products into unit vectors, one row each."""

    def encode(self, products: list[Product]) -> Vectors: ...


class Shard(NamedTuple):
    """The products of one file, in row order, and a vector for each."""

    products: list[Product]
    vectors: Vectors


class _Summary(NamedTuple):
    """What the rest of the store needs to know about a shard after its file is written."""

    departments: Counter[str]
    cards: set[Card]
    center: Vectors


def stage_store(
    staging: Path, vocab: Vocab, encoder: Encoder, *, products: int = STORE_PRODUCTS
) -> None:
    """Write every shard, the router and the pictures into ``staging``, ready to sign."""
    (staging / SHARDS_SUBDIR).mkdir()
    first = _first_shard(vocab, encoder)
    summaries = [_summary(first)]
    for number in range(1, 1 + len(vocab.shelves) // SHELVES_PER_SHARD):
        shard = shelf_shard(vocab, number, encoder, products=products)
        _stage_shard(staging, number, shard)
        summaries.append(_summary(shard))
    departments = sum((summary.departments for summary in summaries), Counter[str]())
    _stage_shard(staging, 0, first, {**departments, "": departments.total()})
    _stage_router(staging, [summary.center for summary in summaries])
    _stage_pictures(staging, set().union(*(summary.cards for summary in summaries)))


def stage_bought_together(staging: Path, sessions: Path) -> None:
    """Write what "Customers also bought" shows, counted from a log of made-up sessions."""
    counted = cooccurrence_from_log(sessions.read_text(encoding="utf-8"))
    (staging / "cooccurrence.json").write_text(counted.model_dump_json(), encoding="utf-8")


def stage_sale(staging: Path) -> None:
    """Turn a staged store into the update that a returning visitor downloads."""
    path = staging / shard_relpath(0)
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute(
            "UPDATE products SET price = CAST(price * ? AS INTEGER) + 0.99 WHERE rowid < ?",
            (SALE_PRICE, SALE_PRODUCTS),
        )
    canonicalize_sqlite(path)


def _first_shard(vocab: Vocab, encoder: Encoder) -> Shard:
    """The 720 products a visitor can browse. There are few, so each has a whole vector."""
    products = _products(first_rows(vocab))
    return Shard([_with_picture(product) for product in products], encoder.encode(products))


def shelf_shard(vocab: Vocab, number: int, encoder: Encoder, *, products: int) -> Shard:
    """Shard ``number`` of a store of ``products``: everything on its six shelves."""
    end = number * SHELVES_PER_SHARD
    shelves = [
        _products(shelf_rows(vocab, index, products=products))
        for index in range(end - SHELVES_PER_SHARD, end)
    ]
    vectors = np.vstack([stored_vectors(shelf, encoder) for shelf in shelves])
    return Shard([_only_searched(item, number) for item in chain.from_iterable(shelves)], vectors)


def _products(rows: Iterable[CatalogRow]) -> list[Product]:
    return [_to_product(row.model_dump()) for row in rows]


def stored_vectors(products: list[Product], encoder: Encoder) -> Vectors:
    """The vectors these products ship with: part kind, part own name (see ``OWN_SHARE``)."""
    kinds = [_kind(product) for product in products]
    distinct = {kind.title: kind for kind in kinds}
    row = {title: index for index, title in enumerate(distinct)}
    of_kinds = encoder.encode(list(distinct.values()))[[row[kind.title] for kind in kinds]]
    return _joined(of_kinds, encoder.encode(products))


def _kind(product: Product) -> Product:
    """The product without its brand and the last part of its name, the color or flavor."""
    name, _, _ = product.title.removeprefix(f"{product.brand} ").rpartition(TITLE_SEP)
    return product.model_copy(update={"title": name, "brand": ""})


def _joined(start: Vectors, end: Vectors) -> Vectors:
    """The start of one vector and the end of another, as the quantizer will see them: it
    rotates a vector and scales it to length 1. So the cut is made after the rotation, and each
    part gets a fixed share of that length. One start then always becomes the same bytes."""
    dim = end.shape[1]
    rotation = build_rotation_matrix(dim)
    cut = dim - round(dim * OWN_SHARE)
    parts = start @ rotation[:, :cut], end @ rotation[:, cut:]
    return np.hstack([_scaled(part, math.sqrt(part.shape[1] / dim)) for part in parts]) @ rotation.T


def _scaled(vectors: Vectors, length: float) -> Vectors:
    return vectors * (length / np.linalg.norm(vectors, axis=1, keepdims=True))


def _only_searched(product: Product, shard: int) -> Product:
    """The product as it ships outside shard 0: no description, and its shelf as its one tag."""
    fields = {
        "id": product_id_for_shard(product.id, shard),
        "description": "",
        "tags": product.tags[-1:],
        "popularity_score": round(product.popularity_score * SCORE_STEPS) / SCORE_STEPS,
        "freshness_score": round(product.freshness_score * SCORE_STEPS) / SCORE_STEPS,
    }
    return _with_picture(product.model_copy(update=fields))


def _with_picture(product: Product) -> Product:
    return product.model_copy(update={"image_url": local_image_url(card_for(product).name)})


def _summary(shard: Shard) -> _Summary:
    mean = shard.vectors.mean(axis=0)
    return _Summary(
        Counter(product.category for product in shard.products),
        {card_for(product) for product in shard.products},
        mean / np.linalg.norm(mean),
    )


def _stage_shard(
    staging: Path, number: int, shard: Shard, counts: Mapping[str, int] | None = None
) -> None:
    payload = build_shard_sqlite(shard.products, shard.vectors, global_counts=counts)
    (staging / shard_relpath(number)).write_bytes(payload)


def _stage_router(staging: Path, centers: list[Vectors]) -> None:
    """Every search reads shard 0, so its center is zero: no search is ever closest to it."""
    router = np.vstack([np.zeros_like(centers[0]), *centers[1:]])
    (staging / IVF_CENTROIDS_NAME).write_bytes(router.astype("<f4").tobytes())


def _stage_pictures(staging: Path, cards: Iterable[Card]) -> None:
    (staging / "images").mkdir()
    for card in cards:
        (staging / image_relpath(card.name)).write_text(render_card(card), encoding="utf-8")
