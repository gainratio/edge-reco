"""Load product catalogs from JSONL."""

from __future__ import annotations

from pathlib import Path

from .models import Product


def load_jsonl(path: Path) -> list[Product]:
    """Load products from a JSONL file (one JSON object per line)."""
    with path.open(encoding="utf-8") as lines:
        return [Product.model_validate_json(line) for line in lines if line.strip()]
