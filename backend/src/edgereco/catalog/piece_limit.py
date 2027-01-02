"""Stop a publish that a shopper's browser would refuse to open.

A product list is cut into pieces, so that a browser downloads only the changed ones.
``@gainratio/browser`` refuses a signed list with more than 4,096 different pieces
(``MAX_DISTINCT_CHUNKS`` in its ``engine/sync.js``). The shop would only find out when the
store doesn't open, so the publisher counts the pieces while it cuts them.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from typing import Final

from edgeproc.bundles.chunking import GearCDC

#: The browser's own limit; ``listLimit.test.ts`` checks it against the library.
MAX_DIFFERENT_PIECES: Final[int] = 4096
#: About as many products fit. With names of 96 and descriptions of 282 letters on average,
#: 25,000 make 3,865 pieces and 27,500 are too many. Longer texts leave less room.
USUAL_PRODUCTS: Final[int] = 25_000


class ListTooLargeError(ValueError):
    """The list needs more different pieces than a shopper's browser accepts."""


class LimitedChunker(GearCDC):
    """Cuts like ``GearCDC``, and stops at the first piece a browser wouldn't accept."""

    def __init__(self, **sizes: int) -> None:
        super().__init__(**sizes)
        self._pieces: set[bytes] = set()

    def chunk(self, data: bytes) -> Iterator[bytes]:
        for piece in super().chunk(data):
            self._pieces.add(hashlib.sha256(piece).digest())
            if len(self._pieces) > MAX_DIFFERENT_PIECES:
                raise ListTooLargeError(
                    "this list is too big for a shopper's browser, which opens a list of up "
                    f"to {MAX_DIFFERENT_PIECES:,} pieces. That is about {USUAL_PRODUCTS:,} "
                    "products, and fewer if your descriptions are long"
                )
            yield piece
