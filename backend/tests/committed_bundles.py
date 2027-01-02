"""Read the signed bundles this repo ships, exactly as a visitor's browser receives them."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path
from typing import Final

import zstandard
from edgeproc.bundles.manifest import IndexManifest, VersionPointer
from edgeproc.bundles.sync import materialize_file

_BACKEND: Final = Path(__file__).resolve().parents[1]
_EXAMPLES: Final = _BACKEND / "examples"
_ENGINE_FIXTURES: Final = (
    _BACKEND.parent / "frontend/packages/edgereco-browser/src/engine/__fixtures__"
)
#: The folder the site serves product pictures from.
PUBLIC_IMAGES: Final = _BACKEND.parent / "frontend" / "app" / "public" / "images"


@dataclass(frozen=True)
class CommittedBundle:
    """One signed origin on disk. An update also reads chunks from the bundle it updates."""

    origin: Path
    updates: Path | None = None

    @cached_property
    def manifest(self) -> IndexManifest:
        pointer = VersionPointer.model_validate_json((self.origin / "latest").read_bytes())
        raw = (self.origin / "manifest" / pointer.manifest_hash).read_bytes()
        return IndexManifest.model_validate_json(raw)

    @property
    def named_chunks(self) -> set[str]:
        """Every piece a browser needs for this version."""
        return {chunk.hash for file in self.manifest.files for chunk in file.chunks}

    @property
    def stored_chunks(self) -> set[str]:
        """Every piece in the folder, needed or not."""
        return {path.name for path in (self.origin / "chunk").iterdir()}

    def get_chunk(self, chunk_hash: str) -> bytes:
        own = self.origin / "chunk" / chunk_hash
        path = own if self.updates is None or own.exists() else self.updates / "chunk" / chunk_hash
        return zstandard.ZstdDecompressor().decompress(path.read_bytes())

    def read(self, path: str) -> bytes:
        """One file, reassembled and checked against its signed size and hash."""
        return materialize_file(self, self.manifest, path)

    @property
    def databases(self) -> list[CatalogueDatabase]:
        """Every shard, or the one catalogue file of a bundle that has no shards."""
        return [
            CatalogueDatabase(entry.file_sha256, entry.path, self)
            for entry in self.manifest.files
            if entry.path.endswith(".sqlite")
        ]


@dataclass(frozen=True)
class CatalogueDatabase:
    """One signed catalogue file. Equal to any other file with the same signed bytes."""

    sha256: str
    path: str = field(compare=False)
    bundle: CommittedBundle = field(compare=False)

    def query(self, sql: str) -> Iterator[tuple[str, ...]]:
        with closing(sqlite3.connect(":memory:")) as conn:
            conn.deserialize(self.bundle.read(self.path))
            yield from conn.execute(sql)


CATALOG: Final = CommittedBundle(_EXAMPLES / "catalog")
#: Every bundle in the repo: the full catalog, its update, the small one a browser without
#: file storage starts from, and the copy the browser engine is tested on.
SHIPPED: Final = {
    "catalog": CATALOG,
    "catalog-delta": CommittedBundle(_EXAMPLES / "catalog-delta", updates=CATALOG.origin),
    "catalog-starter": CommittedBundle(_EXAMPLES / "catalog-starter"),
    "browser-fixture": CommittedBundle(_ENGINE_FIXTURES / "bundle" / "catalog"),
}
