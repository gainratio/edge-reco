"""Build and sign the two small bundles from the start of the demo catalog.

Both come from ``examples/source/catalog.csv``, which ``scripts/generate_catalog.py`` writes.

The browser engine's test bundle holds all 5,040 products of that file and every kind of
file a bundle can have. The search fixtures are made from it, so make those again afterwards
(``scripts/gen_*_fixture.py``).

``examples/catalog-starter`` holds 504 of them and no pictures. Safari starts from it where a
page may not keep files, as in a private window, because there the store has to fit in memory.

Run from backend/. This needs ``examples/keys/private.key``, and the first time a download of
the embedding model::

    EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 uv run python scripts/rebuild_example_bundle.py

The store itself, a million products, comes from ``scripts/build_1m_catalog.py``.
"""

from __future__ import annotations

import tempfile
from itertools import groupby, islice
from operator import attrgetter
from pathlib import Path
from typing import Final, NamedTuple

from edgereco.catalog.demo_store import CATALOG_ID, Encoder, stage_bought_together
from edgereco.catalog.loader import load_jsonl
from edgereco.catalog.models import Product
from edgereco.catalog.origin import continue_from, replace_folder, served_files
from edgereco.catalog.product_image import ImageMode
from edgereco.catalog.publish import publish_bundle
from edgereco.cli import build_catalog
from edgereco.embeddings.encoder import DEFAULT_MODEL_NAME, EMBEDDING_DIM, ProductEncoder
from edgereco.embeddings.index import VectorIndex

BACKEND: Final = Path(__file__).resolve().parent.parent
EXAMPLES: Final = BACKEND / "examples"
SOURCE_CSV: Final = EXAMPLES / "source" / "catalog.csv"
DEMO_SESSIONS: Final = EXAMPLES / "source" / "demo_sessions.jsonl"
#: The starter draws on the 720 products a visitor can browse, 60 in each department.
BROWSABLE: Final = 720
STARTER_PER_DEPARTMENT: Final = 42


class Targets(NamedTuple):
    """The folders that receive the finished bundles."""

    test_bundle: Path
    starter: Path


COMMITTED: Final = Targets(
    BACKEND.parent / "frontend/packages/edgereco-browser/src/engine/__fixtures__/bundle/catalog",
    EXAMPLES / "catalog-starter",
)


def build(source_csv: Path, targets: Targets, key: Path, encoder: Encoder) -> None:
    """Build both bundles and replace what is in ``targets``."""
    products = _products(source_csv)
    _publish(targets.test_bundle, key, encoder, products, ImageMode.LOCAL)
    _publish(targets.starter, key, encoder, _starter(products), ImageMode.LOCAL_NO_IMAGES)


def _products(source_csv: Path) -> list[Product]:
    """The products of a csv, converted the way any store's are."""
    with tempfile.TemporaryDirectory() as scratch:
        converted = Path(scratch, "products.jsonl")
        build_catalog(source_csv, converted)
        return load_jsonl(converted)


def _starter(products: list[Product]) -> list[Product]:
    departments = groupby(products[:BROWSABLE], key=attrgetter("category"))
    return [item for _, own in departments for item in islice(own, STARTER_PER_DEPARTMENT)]


def _publish(
    target: Path, key: Path, encoder: Encoder, products: list[Product], pictures: ImageMode
) -> None:
    with tempfile.TemporaryDirectory(prefix="edgereco-bundle-") as scratch:
        staging, origin = Path(scratch, "staging"), Path(scratch, "origin")
        continue_from(target, origin)
        _stage(staging, encoder, products)
        publish_bundle(
            staging_dir=staging,
            origin_dir=origin,
            private_key_path=key,
            catalog_id=CATALOG_ID,
            version="v1",
            embedding_model=DEFAULT_MODEL_NAME,
            embedding_dim=EMBEDDING_DIM,
            embedding_count=len(products),
            product_count=len(products),
            image_mode=pictures,
        )
        replace_folder(target, served_files(origin))


def _stage(staging: Path, encoder: Encoder, products: list[Product]) -> None:
    """Write the files that the publisher does not make itself."""
    ids = [product.id for product in products]
    index = VectorIndex.build(encoder.encode(products), ids, dim=EMBEDDING_DIM)
    index.save(staging / "vector")
    lines = (f"{product.model_dump_json()}\n" for product in products)
    (staging / "products.jsonl").write_text("".join(lines), encoding="utf-8")
    stage_bought_together(staging, DEMO_SESSIONS)


def main() -> None:
    build(SOURCE_CSV, COMMITTED, EXAMPLES / "keys" / "private.key", ProductEncoder())


if __name__ == "__main__":
    main()
