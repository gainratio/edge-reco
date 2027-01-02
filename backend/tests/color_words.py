"""A product's name without its colors. Two names that are then equal are one product."""

from __future__ import annotations

import re
from typing import Final

COLOR_WORDS: Final = (
    *("Black", "White", "Gray", "Silver", "Graphite", "Charcoal", "Ivory", "Cream", "Beige"),
    *("Tan", "Khaki", "Brown", "Espresso", "Cognac", "Bronze", "Copper", "Gold", "Yellow"),
    *("Mustard", "Orange", "Terracotta", "Red", "Burgundy", "Pink", "Blush", "Rose", "Purple"),
    *("Lavender", "Blue", "Navy", "Teal", "Turquoise", "Green", "Olive", "Sage", "Mint"),
)
_COLOR: Final = re.compile(rf"\b({'|'.join(COLOR_WORDS)})\b", re.IGNORECASE)


def without_colors(name: str) -> str:
    return _COLOR.sub("", name)
