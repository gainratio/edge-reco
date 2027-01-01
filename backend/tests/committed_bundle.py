"""Read the demo bundle committed at ``examples/catalog``, checking each file's hash."""

from __future__ import annotations

import hashlib
import json
from functools import cache
from pathlib import Path
from typing import Final

import zstandard as zstd

CATALOG: Final = Path(__file__).resolve().parents[1] / "examples" / "catalog"


@cache
def manifest() -> dict[str, dict[str, object]]:
    """Every file in the bundle, by path."""
    latest = json.loads((CATALOG / "latest").read_text(encoding="utf-8"))
    raw = json.loads((CATALOG / "manifest" / latest["manifest_hash"]).read_bytes())
    return {entry["path"]: entry for entry in raw["files"]}


def materialize(path: str) -> bytes:
    """One file's bytes, put back together from its chunks."""
    entry = manifest()[path]
    dctx = zstd.ZstdDecompressor()
    chunks = entry["chunks"]
    assert isinstance(chunks, list)
    blob = b"".join(dctx.decompress((CATALOG / "chunk" / c["hash"]).read_bytes()) for c in chunks)
    assert hashlib.sha256(blob).hexdigest() == entry["file_sha256"]
    return blob
