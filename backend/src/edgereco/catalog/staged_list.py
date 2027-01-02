"""Read a product list and its index from a staging folder."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Final

import numpy as np

from edgereco.catalog.loader import load_jsonl
from edgereco.catalog.split_store import IndexedList
from edgereco.embeddings.index import EMBEDDINGS_FILE, STATE_FILE
from edgereco.safe_io import open_regular_file, read_regular_bytes

#: Larger than the index of any list that fits a browser, which takes 2.6 GB.
_MAX_INDEX_BYTES: Final = 4 * 1024**3


class StagedListError(ValueError):
    """The staging folder doesn't hold a product list together with its own index."""


def read_indexed_list(staging_dir: Path) -> IndexedList:
    """The products that ``edgereco index`` saw, and the vector it made for each.

    The index has to hold exactly these products. A list that changed after
    ``edgereco index`` ran would give a product another one's vector.
    """
    products = load_jsonl(staging_dir / "products.jsonl")
    if not products:
        raise StagedListError(f"{staging_dir / 'products.jsonl'} has no products in it")
    vector_dir = staging_dir / "vector"
    if [product.id for product in products] != _indexed_ids(vector_dir / STATE_FILE):
        raise StagedListError(
            f"{vector_dir} was not made from this product list; run `edgereco index` again"
        )
    path = vector_dir / EMBEDDINGS_FILE
    with open_regular_file(path, label=path.name, max_bytes=_MAX_INDEX_BYTES) as vectors:
        matrix = np.memmap(vectors, dtype="<f4", mode="r")
    return IndexedList(products, matrix.reshape(len(products), -1))


def _indexed_ids(state_path: Path) -> list[str]:
    """The product of each row in the index, or none if there is no index yet."""
    if not state_path.exists():
        return []
    state = read_regular_bytes(state_path, label=state_path.name, max_bytes=_MAX_INDEX_BYTES)
    return list(json.loads(state)["faiss_ids"])
