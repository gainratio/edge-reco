"""Write the demo store's made-up shopping baskets to ``examples/source/demo_sessions.jsonl``.

LABELED DEMO DATA: nobody bought these things. No shopper data ever leaves the browser, so
what the store shows under "Frequently bought together" is counted from made-up baskets, with
the same math a shop would use on real ones (``edgereco.reco.cooccurrence``).

Every basket is filled for one occasion. The vocabulary says what the things on a shelf are
bought for, such as "a hike" or "a new phone", and a basket holds one thing from each shelf
that serves the same occasion. The same vocabulary always gives the same file.

Run from backend/::

    uv run python scripts/gen_demo_sessions.py

Then run the two scripts that read it, ``scripts/rebuild_example_bundle.py`` and
``scripts/build_1m_catalog.py``.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator, Sequence
from itertools import chain, islice
from pathlib import Path
from typing import Final

from edgereco.catalog.models import EventType
from edgereco.catalog.synthetic import Vocab, first_rows, load_vocab
from edgereco.reco.cooccurrence import SessionEvent, SessionLog

OUT: Final = Path(__file__).resolve().parent.parent / "examples" / "source" / "demo_sessions.jsonl"
#: What happens to each basket, for every time that the dealing goes round the shelves. What is
#: bought counts for more than what is only clicked. So a product goes best with what it met the
#: first time, one thing from every other shelf, and the second time adds more of each kind.
LAPS: Final[tuple[EventType, ...]] = ("cart", "click")


def session_log(vocab: Vocab) -> str:
    """Every basket as a shopping session, one JSON object to a line."""
    baskets = chain.from_iterable(_baskets(shelves) for shelves in _occasions(vocab).values())
    sessions = (
        SessionLog(session_id=f"demo-s{number:04d}", events=basket)
        for number, basket in enumerate(baskets)
    )
    return "".join(f"{session.model_dump_json()}\n" for session in sessions)


def _occasions(vocab: Vocab) -> dict[str, list[list[str]]]:
    """For each occasion the shelves that serve it, every one as a list of product ids."""
    occasions: defaultdict[str, list[list[str]]] = defaultdict(list)
    rows = first_rows(vocab)
    for leaf in chain.from_iterable(category.leaves for category in vocab.categories):
        shelf = [row.asin for row in islice(rows, leaf.count)]
        for occasion in leaf.bought_for:
            occasions[occasion].append(shelf)
    return occasions


def _baskets(shelves: Sequence[Sequence[str]]) -> Iterator[list[SessionEvent]]:
    """One product from each shelf at a time, going round the shelves like a dealer."""
    longest = max(len(shelf) for shelf in shelves)
    for lap, event_type in enumerate(LAPS):
        for turn in range(longest):
            yield [
                SessionEvent(
                    product_id=shelf[(turn + lap * place) % len(shelf)], event_type=event_type
                )
                for place, shelf in enumerate(shelves)
            ]


def main() -> None:
    OUT.write_text(session_log(load_vocab()), encoding="utf-8")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
