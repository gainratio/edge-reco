"""Build a canonical single-file ``catalogue.sqlite`` database for the signed bundle.

Materializes the staged ``products.jsonl``, ``vector/state.json``, and
``vector/embeddings.f32`` into one SQLite database containing:

- ``products``: one row per product in ``faiss_ids`` row order (``rowid = 0 .. N-1``),
  with display/scoring fields and its ``embedding`` float32 ``BLOB``.
- ``products_fts``: pre-populated FTS5 external-content index over ``products``
  (``title``, ``category``, ``tags``, ``brand``) with the ``unicode61`` tokenizer.

The resulting file is canonicalized via ``edgeproc.bundles.sqlite.canonicalize_sqlite``
(``journal_mode=DELETE``, ``page_size=4096``, ``VACUUM``, zeroed volatile header
change counters) so Gear-CDC chunks align with 4 KiB SQLite B-tree pages and
``@gainratio/browser``'s ``importDatabase`` can swap the database in place without
rebuilding FTS5 in the browser on cold boot.
"""

from __future__ import annotations

import json
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from typing import Final

import numpy as np
from edgeproc.bundles.sqlite import canonicalize_sqlite
from numpy.typing import NDArray

from edgereco.catalog.models import Product
from edgereco.catalog.turboquant import populate_turboquant_shadow

CATALOGUE_SQLITE_NAME: Final[str] = "catalogue.sqlite"
_FLOAT32_BYTES: Final[int] = 4

type ProductRow = tuple[int, str, str, str, str, str, str, str, float, float, float, str, bytes]

_TABLES: Final[tuple[str, ...]] = (
    """CREATE TABLE products(
        rowid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        tags TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        brand TEXT NOT NULL,
        price REAL NOT NULL DEFAULT 0,
        popularity_score REAL NOT NULL DEFAULT 0,
        freshness_score REAL NOT NULL DEFAULT 0,
        image_url TEXT NOT NULL DEFAULT '',
        embedding BLOB NOT NULL
    )""",
    """CREATE VIRTUAL TABLE products_fts USING fts5(
        title, category, tags, brand,
        content = 'products', content_rowid = 'rowid',
        tokenize = "unicode61 remove_diacritics 2 tokenchars '-'''"
    )""",
    """CREATE TABLE _sqliteai_vector (
        tblname TEXT,
        colname TEXT,
        key TEXT,
        value ANY,
        PRIMARY KEY(tblname, colname, key)
    )""",
)
#: For paging through a department and for the popular and new rows. Search uses none of them.
_BROWSE_INDEXES: Final[tuple[str, ...]] = (
    "CREATE INDEX idx_products_category_rowid ON products(category, rowid)",
    "CREATE INDEX idx_products_popularity ON products(popularity_score DESC, rowid ASC)",
    "CREATE INDEX idx_products_freshness ON products(freshness_score DESC, rowid ASC)",
)

_INSERT_PRODUCT_SQL: Final[str] = (
    "INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
)


def can_stage_catalogue_sqlite(
    staging_dir: Path, *, embedding_dim: int, embedding_count: int
) -> bool:
    """Return ``True`` when ``staging_dir`` carries a complete ``faiss_ids`` + float32 matrix."""
    state_path = staging_dir / "vector" / "state.json"
    emb_path = staging_dir / "vector" / "embeddings.f32"
    expected_bytes = embedding_count * embedding_dim * _FLOAT32_BYTES
    if not (_is_regular_file(state_path) and _is_regular_file(emb_path)):
        return False
    return emb_path.stat().st_size == expected_bytes and _has_faiss_ids(state_path, embedding_count)


def _is_regular_file(path: Path) -> bool:
    return path.is_file() and not path.is_symlink()


def _has_faiss_ids(state_path: Path, expected_count: int) -> bool:
    try:
        raw = json.loads(state_path.read_text(encoding="utf-8"))
    except ValueError:
        return False
    ids = raw.get("faiss_ids") if isinstance(raw, dict) else None
    return isinstance(ids, list) and len(ids) == expected_count


def _quantize_embeddings_int8(embeddings: bytes, count: int, dim: int) -> bytes:
    """Quantize L2-normalized float32 embeddings to per-row symmetric int8."""
    matrix = np.frombuffer(embeddings, dtype=np.float32).reshape(count, dim)
    max_abs = np.max(np.abs(matrix), axis=1, keepdims=True)
    scale = np.where(max_abs > 0, 127.0 / max_abs, 0.0)
    scaled = matrix * scale
    if count > 720:
        out = np.empty((count, dim), dtype=np.int8)
        out[:720] = np.clip(np.round(scaled[:720]), -127, 127).astype(np.int8)
        out[720:] = np.clip(np.round(scaled[720:] / 24.0) * 24.0, -127, 127).astype(np.int8)
        return out.tobytes()
    return np.clip(np.round(scaled), -127, 127).astype(np.int8).tobytes()


def _resolve_vector_storage(
    embeddings: bytes,
    count: int,
    embedding_dim: int,
    *,
    quantize_int8: bool,
    prequantize_turbo2: bool,
) -> tuple[bytes, int, NDArray[np.float32] | None]:
    if prequantize_turbo2:
        matrix = np.frombuffer(embeddings, dtype=np.float32).reshape(count, embedding_dim)
        return b"", 0, matrix
    if quantize_int8:
        return _quantize_embeddings_int8(embeddings, count, embedding_dim), embedding_dim, None
    return embeddings, embedding_dim * _FLOAT32_BYTES, None


def build_catalogue_sqlite(
    staging_dir: Path,
    *,
    embedding_dim: int,
    embedding_count: int,
    quantize_int8: bool = False,
    prequantize_turbo2: bool = False,
) -> bytes:
    """Build and return canonical ``catalogue.sqlite`` bytes from ``staging_dir``."""
    products_by_id = _load_staged_products(staging_dir / "products.jsonl")
    ids = _load_faiss_ids(staging_dir / "vector" / "state.json", embedding_count)
    embeddings = (staging_dir / "vector" / "embeddings.f32").read_bytes()
    f32_row_bytes = embedding_dim * _FLOAT32_BYTES
    if len(embeddings) != len(ids) * f32_row_bytes:
        raise ValueError(
            f"embeddings.f32 has {len(embeddings)} bytes; expected {len(ids) * f32_row_bytes}"
        )
    vector_bytes, row_bytes, turbo_matrix = _resolve_vector_storage(
        embeddings,
        len(ids),
        embedding_dim,
        quantize_int8=quantize_int8,
        prequantize_turbo2=prequantize_turbo2,
    )
    rows = [
        _product_row(
            row_idx,
            product_id,
            products_by_id.get(product_id),
            vector_bytes,
            row_bytes,
            compact=(quantize_int8 or prequantize_turbo2) and row_idx >= 720,
        )
        for row_idx, product_id in enumerate(ids)
    ]
    return _write_canonical_sqlite(rows, turbo_matrix=turbo_matrix)


def _load_staged_products(products_path: Path) -> dict[str, Product]:
    products: dict[str, Product] = {}
    for line in products_path.read_text(encoding="utf-8").split("\n"):
        if line.strip():
            product = Product.model_validate_json(line)
            products[product.id] = product
    return products


def _load_faiss_ids(state_path: Path, expected_count: int) -> list[str]:
    raw = json.loads(state_path.read_text(encoding="utf-8"))
    ids = raw.get("faiss_ids") if isinstance(raw, dict) else None
    if not isinstance(ids, list) or len(ids) != expected_count:
        raise ValueError(f"vector/state.json faiss_ids length != {expected_count}")
    return [str(item) for item in ids]


def _resolve_row_tags(product: Product) -> list[str]:
    if product.tags:
        return [t[:12] for t in product.tags[:1]]
    return [product.category.split()[0].lower()] if product.category else []


def _compact_product(product: Product) -> Product:
    return product.model_copy(
        update={
            "title": product.title[:52].strip(),
            "description": "",
            "tags": _resolve_row_tags(product),
            "brand": product.brand[:14].strip(),
        }
    )


def _product_row(
    row_idx: int,
    product_id: str,
    product: Product | None,
    embeddings: bytes,
    row_bytes: int,
    *,
    compact: bool = False,
) -> ProductRow:
    base = product or Product(id=product_id, title="", category="")
    start = row_idx * row_bytes
    return product_row(
        row_idx,
        _compact_product(base) if compact else base,
        embeddings[start : start + row_bytes],
    )


def product_row(rowid: int, product: Product, embedding: bytes = b"") -> ProductRow:
    """One row of ``products``. ``embedding`` stays empty where the file holds 2-bit vectors."""
    return (
        rowid,
        product.id,
        product.title,
        product.description,
        product.category,
        " ".join(product.tags),
        json.dumps(product.tags, ensure_ascii=False, separators=(",", ":")),
        product.brand,
        product.price or 0.0,
        product.popularity_score,
        product.freshness_score,
        product.image_url,
        embedding,
    )


def _write_canonical_sqlite(
    rows: list[ProductRow],
    *,
    turbo_matrix: NDArray[np.float32] | None = None,
) -> bytes:
    with tempfile.TemporaryDirectory(prefix="edgereco-sqlite-") as tmp:
        db_path = Path(tmp) / CATALOGUE_SQLITE_NAME
        with closing(sqlite3.connect(db_path)) as conn:
            conn.execute("PRAGMA page_size = 4096")
            conn.execute("PRAGMA journal_mode = DELETE")
            with conn:
                for statement in (*_TABLES, *_BROWSE_INDEXES):
                    conn.execute(statement)
                conn.executemany(_INSERT_PRODUCT_SQL, rows)
                conn.execute("INSERT INTO products_fts(products_fts) VALUES ('rebuild')")
                conn.execute("INSERT INTO products_fts(products_fts) VALUES ('optimize')")
                if turbo_matrix is not None:
                    populate_turboquant_shadow(conn, turbo_matrix, strip_raw_embeddings=False)
        return canonicalize_sqlite(db_path)
