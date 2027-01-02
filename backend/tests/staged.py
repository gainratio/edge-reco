"""A small staged product list with a real index, made without the language model."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import numpy as np

from edgereco.embeddings.index import VectorIndex

_DIM = 384


def write_index(staging: Path, ids: Sequence[str], *, dim: int = _DIM) -> None:
    """Index ``ids`` into ``staging/vector``, the way ``edgereco index`` lays it out."""
    vectors = np.eye(dim, dtype=np.float32)[np.arange(len(ids)) % dim]
    VectorIndex.build(vectors, list(ids), dim=dim).save(staging / "vector")
