"""Build and sign the demo store: 1,000,000 generated products, and the update that follows it.

Everything comes from ``src/edgereco/catalog/synthetic_vocab.json``, so a clean clone can do
this. Only the private key is not in the repository. Make your own, and build into a folder of
your own::

    uv run edgeproc keygen --out /tmp/keys
    EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 uv run python scripts/build_1m_catalog.py \\
        --key /tmp/keys/private.key --output /tmp/store

Most of the time goes into the vectors, about half an hour on an Apple M5 Pro. Add
``--products 20000`` for a small store in a minute.

Three folders come out. ``catalog`` is the store. ``catalog-delta`` is the update that a
returning visitor can apply: the same store with four lower prices, without the chunks it shares
with the first. ``images`` holds the product pictures, for the web server. Without ``--output``
they replace the ones this repository ships.
"""

from __future__ import annotations

import argparse
import tempfile
from pathlib import Path
from typing import Final, NamedTuple, Self

from edgereco.catalog.demo_store import (
    CATALOG_ID,
    Encoder,
    stage_bought_together,
    stage_sale,
    stage_store,
)
from edgereco.catalog.origin import continue_from, replace_folder, served_files
from edgereco.catalog.publish import publish_bundle
from edgereco.catalog.sharded_bundle import SHARDS_SUBDIR
from edgereco.catalog.synthetic import STORE_PRODUCTS, load_vocab
from edgereco.embeddings.encoder import DEFAULT_MODEL_NAME, EMBEDDING_DIM, ProductEncoder

BACKEND: Final = Path(__file__).resolve().parent.parent
EXAMPLES: Final = BACKEND / "examples"
DEMO_SESSIONS: Final = EXAMPLES / "source" / "demo_sessions.jsonl"
#: The 720 products a visitor can browse, and one for each of the 360 shelves.
SMALLEST_STORE: Final = 1_080


class Targets(NamedTuple):
    """The folders that receive the finished files."""

    catalog: Path
    delta: Path
    images: Path

    @classmethod
    def under(cls, folder: Path) -> Self:
        return cls(folder / "catalog", folder / "catalog-delta", folder / "images")


COMMITTED: Final = Targets(
    EXAMPLES / "catalog",
    EXAMPLES / "catalog-delta",
    BACKEND.parent / "frontend" / "app" / "public" / "images",
)


def build(targets: Targets, key: Path, encoder: Encoder, *, products: int) -> None:
    """Build and sign both versions, and only then replace what is in ``targets``."""
    with tempfile.TemporaryDirectory(prefix="edgereco-store-") as scratch:
        staging, origin = Path(scratch, "staging"), Path(scratch, "origin")
        continue_from(targets.delta, origin)
        _stage(staging, encoder, products)
        _publish(staging, origin, key, "v1", products)
        store = served_files(origin)
        stage_sale(staging)
        _publish(staging, origin, key, "v2", products)
        update = {n: data for n, data in served_files(origin).items() if store.get(n) != data}
        replace_folder(targets.catalog, store)
        replace_folder(targets.delta, update)
        replace_folder(targets.images, _pictures(staging))


def _pictures(staging: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in (staging / "images").iterdir()}


def _stage(staging: Path, encoder: Encoder, products: int) -> None:
    staging.mkdir()
    stage_store(staging, load_vocab(), encoder, products=products)
    stage_bought_together(staging, DEMO_SESSIONS)


def _publish(staging: Path, origin: Path, key: Path, version: str, products: int) -> None:
    publish_bundle(
        staging_dir=staging,
        origin_dir=origin,
        private_key_path=key,
        catalog_id=CATALOG_ID,
        version=version,
        embedding_model=DEFAULT_MODEL_NAME,
        embedding_dim=EMBEDDING_DIM,
        embedding_count=products,
        product_count=products,
        sqlite_only=True,
        ivf_shards=len(list((staging / SHARDS_SUBDIR).iterdir())),
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--key", type=Path, default=EXAMPLES / "keys" / "private.key")
    parser.add_argument("--output", type=Path, help="default: the files this repository ships")
    parser.add_argument("--products", type=int, default=STORE_PRODUCTS)
    args = parser.parse_args()
    if args.products < SMALLEST_STORE:
        parser.error(f"--products must be {SMALLEST_STORE:,} or more")
    targets = COMMITTED if args.output is None else Targets.under(args.output)
    build(targets, args.key, ProductEncoder(), products=args.products)


if __name__ == "__main__":
    main()
