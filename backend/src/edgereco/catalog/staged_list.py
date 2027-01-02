"""Count the products in a staging folder, so that nobody has to type the number."""

from __future__ import annotations

import json
from pathlib import Path

from edgereco.catalog.loader import load_jsonl


class StagedListError(ValueError):
    """The product list doesn't fit its index, or a number given for it is wrong."""


def count_products(staging_dir: Path, *given: int | None) -> int:
    """How many products are staged. Each ``given`` number, if there is one, must agree.

    The index has to hold exactly these products. A list that changed after
    ``edgereco index`` ran would show the shopper a product without a name.
    """
    ids = [product.id for product in load_jsonl(staging_dir / "products.jsonl")]
    if ids != _indexed_ids(staging_dir / "vector" / "state.json"):
        raise StagedListError(
            f"{staging_dir / 'vector'} was not made from this product list; "
            "run `edgereco index` again"
        )
    for number in given:
        _refuse_wrong(number, len(ids))
    return len(ids)


def _indexed_ids(state_path: Path) -> list[str]:
    """The product of each row in the index, or none if there is no index yet."""
    state = json.loads(state_path.read_bytes()) if state_path.is_file() else {}
    return list(state.get("faiss_ids", []))


def _refuse_wrong(number: int | None, counted: int) -> None:
    if number not in {None, counted}:
        raise StagedListError(
            f"the list has {counted} products, not {number}; leave the number out and it is counted"
        )
