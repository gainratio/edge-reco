"""Read a published store back, the way a browser does."""

from __future__ import annotations

import json
from pathlib import Path

import zstandard as zstd


def published(origin: Path) -> dict[str, bytes]:
    """Every file of the store that ``origin`` serves now, by path."""
    latest = json.loads((origin / "latest").read_text(encoding="utf-8"))
    manifest = json.loads((origin / "manifest" / latest["manifest_hash"]).read_bytes())
    unpack = zstd.ZstdDecompressor().decompress
    return {
        entry["path"]: b"".join(
            unpack((origin / "chunk" / chunk["hash"]).read_bytes()) for chunk in entry["chunks"]
        )
        for entry in manifest["files"]
    }
