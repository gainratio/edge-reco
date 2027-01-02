"""Unit tests for sharded 2-bit ``IVF-TurboQuant`` SQLite bundle generation."""

from __future__ import annotations

import json
import sqlite3
import tempfile
from collections.abc import Sequence
from contextlib import closing
from itertools import batched
from pathlib import Path

import numpy as np
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from tests.published import published

from edgereco.catalog.publish import publish_bundle
from edgereco.catalog.shard_words import SHARD_WORDS_NAME
from edgereco.catalog.sharded_bundle import (
    IVF_CENTROIDS_NAME,
    ProductRow,
    build_shard_sqlite,
    product_id_for_shard,
    shard_for_product_id,
    shard_relpath,
)


def _sample_row(rowid: int, product_id: str, category: str = "Electronics") -> ProductRow:
    return (
        rowid,
        product_id,
        f"Title {product_id}",
        "Desc",
        category,
        "wireless audio",
        '["wireless"]',
        "BrandX",
        29.99,
        0.8,
        0.7,
        "/images/NB-00001.svg",
        b"",
    )


def _shard(*products: tuple[str, str, str, str]) -> bytes:
    """A shard of products given as title, category, tags and brand."""
    rows = [
        (row, f"S00-{row}", title, "", category, tags, "[]", brand, 9.99, 0.5, 0.5, "", b"")
        for row, (title, category, tags, brand) in enumerate(products)
    ]
    return build_shard_sqlite(rows, np.ones((len(rows), 384), dtype=np.float32))


def _index_names(payload: bytes) -> set[str]:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.deserialize(payload)
        named = conn.execute("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql <> ''")
        return {name for (name,) in named}


def test_shard_relpath_and_id_routing() -> None:
    assert shard_relpath(0) == "shards/shard_00.sqlite"
    assert shard_relpath(63) == "shards/shard_63.sqlite"
    with pytest.raises(ValueError, match="shard_idx"):
        shard_relpath(-1)
    assert product_id_for_shard("NB-00001", 0, 0) == "NB-00001"
    assert product_id_for_shard("B001", 7, 0) == "S07-B001"
    assert product_id_for_shard("B001", 63, 4) == "S63-B001-4"
    assert shard_for_product_id("NB-00001", 64) == 0
    assert shard_for_product_id("S07-B001", 64) == 7
    assert shard_for_product_id("S63-B001-4", 64) == 63
    assert shard_for_product_id("S99-B001", 64) == 0
    assert shard_for_product_id("plain-id", 64) == 0
    assert shard_for_product_id("S07-B001", 1) == 0


def test_only_the_shard_that_is_browsed_has_browse_indexes() -> None:
    """A visitor pages through shard 0 by department, popularity and date. The others are only
    searched. With a million products their indexes would take 64 MB of the 512 MB there are."""
    rows, vectors = [_sample_row(0, "P1")], np.ones((1, 384), dtype=np.float32)
    assert _index_names(build_shard_sqlite(rows, vectors)) == set()
    assert _index_names(build_shard_sqlite(rows, vectors, global_counts={"": 1})) == {
        "idx_products_category_rowid",
        "idx_products_popularity",
        "idx_products_freshness",
    }


def test_build_shard_sqlite_strips_embeddings_and_stores_global_counts() -> None:
    rng = np.random.default_rng(7)
    vecs = rng.standard_normal((8, 384)).astype(np.float32)
    rows = [_sample_row(i, f"S00-item-{i}") for i in range(8)]
    counts = {"": 1_000_000, "Electronics": 120_000}
    payload = build_shard_sqlite(rows, vecs, global_counts=counts)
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
    rows = [_sample_row(0, "S00-a")]
    vecs = np.zeros((2, 384), dtype=np.float32)
    with pytest.raises(ValueError, match="row count"):
        build_shard_sqlite(rows, vecs)


def _stage(staging: Path, shards: Sequence[bytes]) -> None:
    """Write what a sharded publish starts from."""
    (staging / "shards").mkdir(parents=True)
    (staging / "images").mkdir()
    for index, shard in enumerate(shards):
        (staging / shard_relpath(index)).write_bytes(shard)
    centroids = np.ones((len(shards), 384), dtype=np.float32)
    (staging / IVF_CENTROIDS_NAME).write_bytes(centroids.tobytes())
    (staging / "images" / "NB-00001.svg").write_bytes(b"<svg/>")


def _publish(tmp_path: Path, shards: Sequence[bytes], *, products: int) -> dict[str, bytes]:
    _stage(tmp_path / "staging", shards)
    key_path = tmp_path / "private.key"
    key_path.write_bytes(Ed25519PrivateKey.generate().private_bytes_raw())
    key_path.chmod(0o600)
    publish_bundle(
        staging_dir=tmp_path / "staging",
        origin_dir=tmp_path / "origin",
        private_key_path=key_path,
        catalog_id="sharded-test",
        version="v1",
        embedding_model="test-model",
        embedding_dim=384,
        embedding_count=products,
        product_count=products,
        sqlite_only=True,
        ivf_shards=len(shards),
    )
    return published(tmp_path / "origin")


def test_publish_bundle_sharded_sqlite_only(tmp_path: Path) -> None:
    rows = [_sample_row(i, f"S00-{i}") for i in range(4)]
    shard = build_shard_sqlite(rows, np.ones((4, 384), dtype=np.float32), global_counts={"": 8})
    files = _publish(tmp_path, [shard, shard], products=8)
    assert {IVF_CENTROIDS_NAME, shard_relpath(0), shard_relpath(1)} <= files.keys()
    assert json.loads(files["catalog_meta.json"])["ivf_shards"] == 2


def test_the_published_word_table_counts_the_products_of_each_shard(tmp_path: Path) -> None:
    """A word counts once per product, wherever the keyword index looks, in shard order."""
    shards = [
        _shard(("Copper Kettle, Kettle Only", "Kitchen", "stove", "Talvi")),
        _shard(("Brass Lamp", "Kitchen", "desk", "Mond"), ("Copper Lamp", "Office", "", "Mond")),
    ]
    words, _, cells = _publish(tmp_path, shards, products=3)[SHARD_WORDS_NAME].partition(b"\0")
    none, one, two = 0, 128, 132
    assert dict(zip(words.decode().split("\n"), batched(cells, 2, strict=True), strict=True)) == {
        "": (one, two),
        "brass": (none, one),
        "copper": (one, one),
        "desk": (none, one),
        "kettle": (one, none),
        "kitchen": (one, one),
        "lamp": (none, two),
        "mond": (none, two),
        "office": (none, one),
        "only": (one, none),
        "stove": (one, none),
        "talvi": (one, none),
    }
