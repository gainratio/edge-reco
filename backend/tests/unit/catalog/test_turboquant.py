"""Unit tests for bit-exact 2-bit TurboQuant precomputation."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import numpy as np
import pytest

from edgereco.catalog.turboquant import (
    _beta_interval_moments,
    _beta_pdf_shifted,
    build_rotation_matrix,
    make_turbo_codebook,
    populate_turboquant_shadow,
    quantize_turbo_batch,
)

_EXPECTED_C_CODES_HEX = (
    "dab85959514eab61297be82964a5b076a68bb6d39990aaa9a1566f95d1ae6692"
    "8a95af69757fa49545669558198889911aa91b53aa55a6b55c62ab6e61da6d6d"
    "585a996a5d55965dab969e925e9e7ec7b8477ede6550593a2a64da1ae46aad2d"
)


def test_every_caller_gets_the_same_rotation_and_cannot_change_it() -> None:
    """Folding it takes 80 ms, and a store needs it for each of its 360 shelves."""
    rotation = build_rotation_matrix(8)
    assert rotation is build_rotation_matrix(8)
    with pytest.raises(ValueError, match="read-only"):
        rotation[0, 0] = 1


def test_quantize_turbo_batch_matches_c_sqlite_vector_bytes() -> None:
    dim = 384
    int8_vec = np.zeros(dim, dtype=np.float32)
    int8_vec[0] = 120.0
    int8_vec[7] = 80.0
    int8_vec[13] = -95.0

    rotation = build_rotation_matrix(dim=dim, rounds=12)
    centroids, boundaries = make_turbo_codebook(bits=2, dim=dim)
    blob = quantize_turbo_batch(
        int8_vec.reshape(1, dim),
        np.array([0], dtype="<i8"),
        rotation=rotation,
        centroids=centroids,
        boundaries=boundaries,
    )
    assert len(blob) == 108
    assert blob[:8] == b"\x00" * 8
    assert blob[12:].hex() == _EXPECTED_C_CODES_HEX
    scale = float(np.frombuffer(blob[8:12], dtype="<f4")[0])
    c_scale = float(np.frombuffer(bytes.fromhex("1ddaa13f"), dtype="<f4")[0])
    assert np.isclose(scale, c_scale, rtol=1e-6)
    assert _beta_pdf_shifted(-1.0, dim) == 0.0
    assert _beta_interval_moments(0.5, 0.2, dim) == (0.0, 0.0)


def test_populate_turboquant_shadow_stores_the_vectors_in_blocks(tmp_path: Path) -> None:
    embeddings = np.random.default_rng(7).standard_normal((10, 16)).astype(np.float32)
    with closing(sqlite3.connect(tmp_path / "shadow.sqlite")) as conn:
        conn.execute(
            "CREATE TABLE _sqliteai_vector "
            "(tblname TEXT, colname TEXT, key TEXT, value ANY, PRIMARY KEY(tblname, colname, key))"
        )
        populate_turboquant_shadow(conn, embeddings, block_rows=4)
        qtype = conn.execute(
            "SELECT value FROM _sqliteai_vector "
            "WHERE tblname='products' AND colname='embedding' AND key='qtype'"
        ).fetchone()
        assert qtype == (4,)
        blocks = conn.execute(
            'SELECT rowid1, rowid2, counter, length(data) FROM "vector0_products_embedding" '
            "ORDER BY rowid1"
        ).fetchall()
        assert blocks == [(0, 3, 4, 4 * 16), (4, 7, 4, 4 * 16), (8, 9, 2, 2 * 16)]
