"""Unit tests for sharded 2-bit ``IVF-TurboQuant`` SQLite bundle generation."""

from __future__ import annotations

import json
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

import numpy as np
import pytest
import zstandard as zstd
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from edgereco.catalog.models import Product
from edgereco.catalog.publish import publish_bundle
from edgereco.catalog.sharded_bundle import (
    IVF_CENTROIDS_NAME,
    build_shard_sqlite,
    product_id_for_shard,
    shard_relpath,
)


def _products(count: int) -> list[Product]:
    return [
        Product(
            id=f"NB-{number:05d}",
            title=f"Title {number}",
            category="Electronics",
            tags=["wireless"],
            brand="BrandX",
        )
        for number in range(count)
    ]


def _index_names(payload: bytes) -> set[str]:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.deserialize(payload)
        named = conn.execute("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql <> ''")
        return {name for (name,) in named}


def test_an_id_names_the_shard_its_product_is_in() -> None:
    assert shard_relpath(0) == "shards/shard_00.sqlite"
    assert shard_relpath(60) == "shards/shard_60.sqlite"
    with pytest.raises(ValueError, match="shard_idx"):
        shard_relpath(-1)
    assert product_id_for_shard("NB-00001", 0) == "NB-00001"
    assert product_id_for_shard("NB-00721", 7) == "S07-NB-00721"


def test_only_the_shard_that_is_browsed_has_browse_indexes() -> None:
    """A visitor pages through shard 0 by department, popularity and date. The others are
    only searched, and three indexes each would add 20 MB to the store."""
    products, vectors = _products(4), np.ones((4, 384), dtype=np.float32)
    assert _index_names(build_shard_sqlite(products, vectors)) == set()
    assert _index_names(build_shard_sqlite(products, vectors, global_counts={"": 4})) == {
        "idx_products_category_rowid",
        "idx_products_popularity",
        "idx_products_freshness",
    }


def test_build_shard_sqlite_strips_embeddings_and_stores_global_counts() -> None:
    rng = np.random.default_rng(7)
    vecs = rng.standard_normal((8, 384)).astype(np.float32)
    counts = {"": 1_000_000, "Electronics": 120_000}
    payload = build_shard_sqlite(_products(8), vecs, global_counts=counts)
    with tempfile.NamedTemporaryFile(suffix=".sqlite") as tmp:
        tmp.write(payload)
        tmp.flush()
        with closing(sqlite3.connect(tmp.name)) as conn:
            total, max_emb = conn.execute(
                "SELECT count(*), max(length(embedding)) FROM products"
            ).fetchone()
            assert (total, max_emb) == (8, 0)
            q_rows = conn.execute(
                'SELECT sum(counter) FROM "vector0_products_embedding"'
            ).fetchone()[0]
            assert q_rows == 8
            stored = dict(conn.execute("SELECT category, total FROM _edgereco_global_counts"))
            assert stored == counts


def test_build_shard_sqlite_rejects_mismatched_lengths() -> None:
    with pytest.raises(ValueError, match="1 products but 2 vectors"):
        build_shard_sqlite(_products(1), np.zeros((2, 384), dtype=np.float32))


def test_publish_bundle_sharded_sqlite_only(tmp_path: Path) -> None:
    staging = tmp_path / "staging"
    (staging / "shards").mkdir(parents=True)
    (staging / "images").mkdir(parents=True)
    key_path = tmp_path / "private.key"
    key_path.write_bytes(Ed25519PrivateKey.generate().private_bytes_raw())
    key_path.chmod(0o600)
    vecs = np.ones((4, 384), dtype=np.float32)
    shard_bytes = build_shard_sqlite(_products(4), vecs, global_counts={"": 8})
    (staging / "shards" / "shard_00.sqlite").write_bytes(shard_bytes)
    (staging / "shards" / "shard_01.sqlite").write_bytes(shard_bytes)
    (staging / IVF_CENTROIDS_NAME).write_bytes(np.ones((2, 384), dtype=np.float32).tobytes())
    (staging / "images" / "NB-00001.svg").write_bytes(b"<svg/>")
    origin = tmp_path / "origin"
    publish_bundle(
        staging_dir=staging,
        origin_dir=origin,
        private_key_path=key_path,
        catalog_id="sharded-test",
        version="v1",
        embedding_model="test-model",
        embedding_dim=384,
        embedding_count=8,
        product_count=8,
        sqlite_only=True,
        ivf_shards=2,
    )
    latest = json.loads((origin / "latest").read_text(encoding="utf-8"))
    manifest = json.loads((origin / "manifest" / latest["manifest_hash"]).read_bytes())
    by_path = {entry["path"]: entry for entry in manifest["files"]}
    assert IVF_CENTROIDS_NAME in by_path
    assert "shards/shard_00.sqlite" in by_path
    assert "shards/shard_01.sqlite" in by_path
    dctx = zstd.ZstdDecompressor()
    meta_chunks = by_path["catalog_meta.json"]["chunks"]
    meta_raw = b"".join(
        dctx.decompress((origin / "chunk" / c["hash"]).read_bytes()) for c in meta_chunks
    )
    assert json.loads(meta_raw)["ivf_shards"] == 2
