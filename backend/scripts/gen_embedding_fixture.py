"""Generate the C3a query-embedding parity fixture.

Embeds a small set of representative query/product strings with edge-reco's
``ProductEncoder`` (sentence-transformers ``all-MiniLM-L6-v2``, mean-pooled and
L2-normalized) and commits the resulting 384-d vectors as JSON. The TS parity
test embeds the same strings in-browser with transformers.js and asserts cosine
>= 0.99 against these vectors — proving the in-browser embedder reproduces the
Python sentence-transformers embedding the rest of the pipeline is built on.

Run from backend/::

    .venv/bin/python3 scripts/gen_embedding_fixture.py
    (cd ../frontend/packages/edgereco-browser && pnpm exec biome check --write \
        src/engine/__fixtures__/embedding_parity.json)
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from edgeproc.localvec.encoder import TextEncoder

BACKEND_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_ROOT.parent
FIXTURE = (
    REPO_ROOT / "frontend/packages/edgereco-browser/src/engine/__fixtures__/embedding_parity.json"
)
DIM = 384

# Representative of what gets embedded: short queries, a multi-word query, and the
# longest name among the products a visitor can browse (NB-00017).
STRINGS = [
    "polo shirt",
    "men's running shoes",
    "cotton t-shirt",
    "moisture wicking golf polo",
    (
        "Brisklane Slim Silicone Phone Case | Fits 6.7-inch Phones | Crystal Clear | "
        "Wireless Charging Compatible"
    ),
]


def main() -> None:
    # Build-machine opt-in (edge-proc >=0.4.0 never downloads a model implicitly):
    # this generator embeds with the real sentence-transformers weights, so it may
    # fetch them once. A configured EDGEPROC_MODEL_PATH still wins, and loads offline.
    os.environ.setdefault("EDGEPROC_ALLOW_MODEL_DOWNLOAD", "1")
    encoder = TextEncoder("sentence-transformers/all-MiniLM-L6-v2")
    vectors = [encoder.encode_query(s) for s in STRINGS]
    if any(v.shape[0] != DIM for v in vectors):
        raise ValueError("unexpected embedding dimension")
    fixture = {
        "description": (
            "C3a query-embedding parity fixture: sentence-transformers "
            "all-MiniLM-L6-v2 (mean-pool + L2-norm) vectors for representative "
            "strings. The TS transformers.js embedder must match each at cosine "
            ">= 0.99. Regenerate with scripts/gen_embedding_fixture.py."
        ),
        "model": "sentence-transformers/all-MiniLM-L6-v2",
        "embedding_dim": DIM,
        "items": [{"text": s, "vector": v.tolist()} for s, v in zip(STRINGS, vectors, strict=True)],
    }
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(json.dumps(fixture, indent="\t") + "\n")
    print(f"wrote {FIXTURE.relative_to(REPO_ROOT)} ({FIXTURE.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
