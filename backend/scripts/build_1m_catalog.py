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
import shutil
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Final, NamedTuple, Self

from edgeproc.bundles.manifest import IndexManifest, VersionPointer

from edgereco.catalog.demo_store import Encoder, stage_sale, stage_store
from edgereco.catalog.publish import publish_bundle
from edgereco.catalog.sharded_bundle import SHARDS_SUBDIR
from edgereco.catalog.synthetic import STORE_PRODUCTS, load_vocab
from edgereco.embeddings.encoder import DEFAULT_MODEL_NAME, ProductEncoder
from edgereco.reco.cooccurrence import cooccurrence_from_log

BACKEND: Final = Path(__file__).resolve().parent.parent
EXAMPLES: Final = BACKEND / "examples"
DEMO_SESSIONS: Final = EXAMPLES / "source" / "demo_sessions.jsonl"
#: A returning visitor's browser only accepts updates to the store it already holds, so the
#: id outlives the products it was named after.
CATALOG_ID: Final = "amazon-demo"
EMBEDDING_DIM: Final = 384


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
        _continue_from(targets.delta, origin)
        _stage(staging, encoder, products)
        _publish(staging, origin, key, "v1", products)
        store = _served(origin)
        stage_sale(staging)
        _publish(staging, origin, key, "v2", products)
        update = {name: data for name, data in _served(origin).items() if store.get(name) != data}
        _replace(targets.catalog, store)
        _replace(targets.delta, update)
        _replace(targets.images, {p.name: p.read_bytes() for p in (staging / "images").iterdir()})


def _continue_from(served: Path, origin: Path) -> None:
    """Start ``origin`` at the pointer being served now: ``publish_bundle`` counts on from it."""
    if (served / "latest").exists():
        origin.mkdir()
        shutil.copyfile(served / "latest", origin / "latest")


def _stage(staging: Path, encoder: Encoder, products: int) -> None:
    staging.mkdir()
    stage_store(staging, load_vocab(), encoder, products=products)
    bought_together = cooccurrence_from_log(DEMO_SESSIONS.read_text(encoding="utf-8"))
    (staging / "cooccurrence.json").write_text(bought_together.model_dump_json(), encoding="utf-8")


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


def _served(origin: Path) -> dict[str, bytes]:
    """What ``origin`` serves now: the pointer, its manifest and every chunk that one names."""
    pointer = (origin / "latest").read_bytes()
    name = f"manifest/{VersionPointer.model_validate_json(pointer).manifest_hash}"
    manifest = (origin / name).read_bytes()
    files = IndexManifest.model_validate_json(manifest).files
    chunks = {f"chunk/{chunk.hash}" for file in files for chunk in file.chunks}
    return {
        "latest": pointer,
        name: manifest,
        **{chunk: (origin / chunk).read_bytes() for chunk in chunks},
    }


def _replace(folder: Path, files: Mapping[str, bytes]) -> None:
    """Make ``folder`` hold these files and no others."""
    if folder.exists():
        shutil.rmtree(folder)
    for name, data in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(data)
    print(f"{folder}: {len(files):,} files, {sum(map(len, files.values())) / 1e6:.1f} MB")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--key", type=Path, default=EXAMPLES / "keys" / "private.key")
    parser.add_argument("--output", type=Path, help="default: the files this repository ships")
    parser.add_argument("--products", type=int, default=STORE_PRODUCTS)
    args = parser.parse_args()
    targets = COMMITTED if args.output is None else Targets.under(args.output)
    build(targets, args.key, ProductEncoder(), products=args.products)


if __name__ == "__main__":
    main()
