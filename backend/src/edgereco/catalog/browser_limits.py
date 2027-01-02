"""Refuse a store that a shopper's browser would not open, before anything is published.

The numbers are the ones ``@gainratio/browser`` holds a signed store to (its
``engine/sync.js``); ``listLimit.test.ts`` checks them against the library. Without this, a
shop would only find out when its store doesn't open.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterator, Mapping
from typing import Final

from edgeproc.bundles.chunking import GearCDC

#: How many files a store has at most, pictures included (``MAX_SYNC_FILES``).
MAX_FILES: Final[int] = 1024
#: How large one file is at most, unpacked, and how large all of them are together
#: (``MAX_FILE_BYTES``, ``MAX_TOTAL_UNCOMPRESSED_BYTES``).
MAX_FILE_BYTES: Final[int] = 268_435_456
MAX_STORE_BYTES: Final[int] = 536_870_912
#: How many different pieces the files are cut into at most (``MAX_DISTINCT_CHUNKS``).
MAX_DIFFERENT_PIECES: Final[int] = 4096
#: What fits, in the same words everywhere a shop reads it. With names of 66 letters on average,
#: it was 748,000 products with descriptions of 212 letters, and 1,123,000 without any.
WHAT_FITS: Final = "about 700,000 products with short descriptions, or a million without"


class ListTooLargeError(ValueError):
    """The product list makes a store that a shopper's browser would not open."""


def _too_large(most: str) -> ListTooLargeError:
    return ListTooLargeError(
        f"this list is too big for a shopper's browser, which takes {most} at most. That is "
        f"{WHAT_FITS}"
    )


def refuse_too_large(files: Mapping[str, bytes]) -> None:
    """Stop if ``files`` are too many for a browser, or too large, each or all together."""
    if len(files) > MAX_FILES:
        raise ListTooLargeError(
            f"this store is too big for a shopper's browser, which takes {MAX_FILES:,} files at "
            f"most, pictures included. It has {len(files):,}"
        )
    sizes = [len(data) for data in files.values()]
    if max(sizes) > MAX_FILE_BYTES:
        raise _too_large(f"{MAX_FILE_BYTES:,} bytes in one file")
    if sum(sizes) > MAX_STORE_BYTES:
        raise _too_large(f"{MAX_STORE_BYTES:,} bytes")


class LimitedChunker(GearCDC):
    """Cuts like ``GearCDC``, and stops at the first piece a browser wouldn't accept."""

    def __init__(self, **sizes: int) -> None:
        super().__init__(**sizes)
        self._pieces: set[bytes] = set()

    def chunk(self, data: bytes) -> Iterator[bytes]:
        for piece in super().chunk(data):
            self._pieces.add(hashlib.sha256(piece).digest())
            if len(self._pieces) > MAX_DIFFERENT_PIECES:
                raise _too_large(f"{MAX_DIFFERENT_PIECES:,} pieces")
            yield piece
