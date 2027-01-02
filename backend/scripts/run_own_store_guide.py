"""Run "Put your own products in the store" in docs/QUICKSTART.md, word for word.

``frontend/app/tests/e2e-browsers/own-store.spec.ts`` opens the store this makes. So CI
stops when a command in the guide no longer works, or makes a list the store can't open.

Run from backend/. HOME_DIR stands in for the reader's home folder. MORE is how many made-up
products the shop sells besides the guide's three; 17,000 are too many for a single file::

    uv run python scripts/run_own_store_guide.py HOME_DIR [MORE]
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from itertools import cycle, islice
from pathlib import Path
from typing import Final

REPO = Path(__file__).resolve().parents[2]
GUIDE = REPO / "docs" / "QUICKSTART.md"
HEADING = "## 5. Put your own products in the store\n"
#: What the shop sells besides, in the guide's own departments. None of it is warm for the feet.
MADE_UP: Final = (("Coffee Mug", "Kitchen"), ("Rain Jacket", "Clothing"), ("Garden Hose", "Home"))


def _blocks(language: str) -> list[str]:
    """The guide's code blocks in ``language``, in reading order, up to the next heading."""
    section = GUIDE.read_text(encoding="utf-8").partition(HEADING)[2].partition("\n#")[0]
    return re.findall(rf"^```{language}\n(.*?)^```", section, re.DOTALL | re.MULTILINE)


def _with_more(csv: str, more: int) -> str:
    """The guide's list with ``more`` products before its own. A long store shows only some of
    each department before a search: the first of them here, so never one of the guide's."""
    header, products = csv.split("\n", 1)
    made_up = (
        f"MORE-{number},{name} {number},,{department},Plainly,9.50"
        for number, (name, department) in enumerate(islice(cycle(MADE_UP), more))
    )
    return "\n".join([header, *made_up, products])


def main() -> None:
    home = Path(sys.argv[1]).resolve()
    more = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    store = home / "my-store"
    store.mkdir(parents=True)
    (store / "products.csv").write_text(_with_more(_blocks("csv")[0], more), encoding="utf-8")
    # The other blocks build, fill and open the store; the browser test does that.
    commands = "".join(block for block in _blocks("bash") if "uv run" in block)
    model_cache = os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface"))
    subprocess.run(  # noqa: S603 - fixed interpreter, text of our own guide
        ["/usr/bin/env", "bash", "-euxc", commands],
        cwd=REPO,
        env={**os.environ, "HOME": str(home), "HF_HOME": model_cache},
        check=True,
    )


if __name__ == "__main__":
    main()
