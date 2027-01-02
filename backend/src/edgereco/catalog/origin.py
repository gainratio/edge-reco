"""The folder a signed bundle is served from: ``latest``, its manifest and its chunks.

``publish_bundle`` leaves more than that in the folder it writes: older versions, a second
copy of every chunk, a lock. These functions carry over only what a browser can ask for.
"""

from __future__ import annotations

import shutil
from collections.abc import Mapping
from pathlib import Path

from edgeproc.bundles.manifest import IndexManifest, VersionPointer


def continue_from(served: Path, origin: Path) -> None:
    """Start ``origin`` at the version being served now: ``publish_bundle`` counts on from it."""
    if (served / "latest").exists():
        origin.mkdir()
        shutil.copyfile(served / "latest", origin / "latest")


def served_files(origin: Path) -> dict[str, bytes]:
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


def replace_folder(folder: Path, files: Mapping[str, bytes]) -> None:
    """Make ``folder`` hold these files and no others."""
    if folder.exists():
        shutil.rmtree(folder)
    for name, data in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(data)
