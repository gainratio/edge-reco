"""Write a store too big for one file as many: the 2-bit ``IVF-TurboQuant`` shards.

A shard is a complete SQLite catalogue of some of the products: their rows, a word index and
a 2-bit vector each. ``ivf_centroids.f32`` holds the average vector of every shard, and a
search opens only the shards whose average is closest to what the shopper typed.

Shard 0 is different. Every visitor downloads it first, browses it, and searches it every
time. So it alone carries the browse indexes and the store's product counts.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Mapping, Sequence
from typing import Final

import numpy as np
from numpy.typing import NDArray

from edgereco.catalog.models import Product
from edgereco.catalog.sqlite_bundle import product_row, write_catalogue
from edgereco.catalog.turboquant import populate_turboquant_shadow

IVF_CENTROIDS_NAME: Final[str] = "ivf_centroids.f32"
SHARDS_SUBDIR: Final[str] = "shards"


def shard_relpath(shard_idx: int) -> str:
    """Return the manifest-relative path for ``shard_idx`` (``shards/shard_XX.sqlite``)."""
    if shard_idx < 0:
        raise ValueError(f"shard_idx must be >= 0, got {shard_idx}")
    return f"{SHARDS_SUBDIR}/shard_{shard_idx:02d}.sqlite"


def product_id_for_shard(product_id: str, shard_idx: int) -> str:
    """The id a product ships under. It names the shard, so a link to a product opens one file."""
    return f"S{shard_idx:02d}-{product_id}" if shard_idx else product_id


def _write_global_counts(conn: sqlite3.Connection, global_counts: Mapping[str, int]) -> None:
    conn.execute(
        "CREATE TABLE _edgereco_global_counts (category TEXT PRIMARY KEY, total INTEGER NOT NULL)"
    )
    conn.executemany(
        "INSERT INTO _edgereco_global_counts VALUES (?, ?)",
        sorted(global_counts.items()),
    )


def build_shard_sqlite(
    products: Sequence[Product],
    vectors: NDArray[np.float32],
    *,
    global_counts: Mapping[str, int] | None = None,
) -> bytes:
    """One shard, ready to sign. Pass ``global_counts`` (department -> products) for shard 0."""
    if len(products) != len(vectors):
        raise ValueError(f"{len(products)} products but {len(vectors)} vectors")

    def add_tables(conn: sqlite3.Connection) -> None:
        populate_turboquant_shadow(conn, vectors)
        if global_counts is not None:
            _write_global_counts(conn, global_counts)

    return write_catalogue(
        (product_row(rowid, product) for rowid, product in enumerate(products)),
        browsable=global_counts is not None,
        add_tables=add_tables,
    )
