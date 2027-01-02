"""A stand-in for the language model: no download, and no meaning."""

from __future__ import annotations

from hashlib import sha256

import numpy as np
from numpy.typing import NDArray

from edgereco.catalog.models import Product


class FakeEncoder:
    """Every different text points somewhere else, and the same text always the same way."""

    def encode(self, products: list[Product]) -> NDArray[np.float32]:
        rows = np.vstack([self._direction(product) for product in products])
        return rows.astype(np.float32)

    def _direction(self, product: Product) -> NDArray[np.float64]:
        text = repr((product.title, product.category, product.tags, product.brand))
        seed = int.from_bytes(sha256(text.encode()).digest()[:8], "big")
        vector = np.random.default_rng(seed).standard_normal(384)
        return vector / float(np.linalg.norm(vector))
