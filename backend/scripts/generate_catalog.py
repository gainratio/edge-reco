"""Write the start of the synthetic Nimbus demo catalog to ``examples/source/catalog.csv``.

The catalog is generated, not collected: invented brands and product text from the
committed vocabulary (``src/edgereco/catalog/synthetic_vocab.json``), assembled by
``edgereco.catalog.synthetic``. It is part of this repo and MIT licensed like the
rest of it. Same seed -> byte-identical file (``tests/unit/catalog/test_synthetic.py``).

The csv holds the first 5,040 products, which the browser engine is tested on. The full
store is never written to a csv: ``scripts/build_1m_catalog.py`` generates it as it builds.

Run from backend/::

    uv run python scripts/generate_catalog.py            # default seed
    uv run python scripts/generate_catalog.py --seed 7   # a different catalog

Then build what is made from it: ``scripts/rebuild_example_bundle.py`` for the two small
bundles, and ``scripts/build_1m_catalog.py`` for the store.
"""

from __future__ import annotations

import argparse
from itertools import islice
from pathlib import Path

from edgereco.catalog.synthetic import DEFAULT_SEED, SAMPLE_PRODUCTS, generate_rows, render_csv

DEFAULT_OUTPUT = Path(__file__).resolve().parent.parent / "examples" / "source" / "catalog.csv"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    rows = islice(generate_rows(args.seed), SAMPLE_PRODUCTS)
    args.output.write_text(render_csv(rows), encoding="utf-8")
    print(f"wrote {SAMPLE_PRODUCTS} synthetic products (seed {args.seed}) to {args.output}")


if __name__ == "__main__":
    main()
