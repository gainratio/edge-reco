# Python library, CLI and configuration

The browser demo needs no Python. This page is for the optional Python side: the same
search engine as a library, the `edgereco` command line tool, the API server, and the
settings both halves read.

Everything here runs from `backend/` after the setup in
[GETTING_STARTED.md](GETTING_STARTED.md) (Python 3.13, uv, then
`uv sync --group dev --reinstall-package assay-engine`).

## Why meaning matters: one search, two ways

An ordinary search box matches words. Search the 1,000,000-product demo catalog for
"something for my aching back" by words alone and you only get products whose titles
say "back". EdgeReco runs the word match and a meaning match, then merges them, so a
heating pad (whose title never says "back") joins the results.

This script runs both in plain Python, on a small signed catalog in this repository (504
products):

```python
# Save as backend/demo.py, then:
#   cd backend && EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 uv run python demo.py
from pathlib import Path
from edgeproc.bundles.signing import Ed25519Verifier
from edgereco.api.deps import ServiceContainer
from edgereco.search.hybrid import reciprocal_rank_fusion

# Sync the small signed catalog, verify it, and load the engine locally.
engine = ServiceContainer.from_synced(
    base_url=str(Path("examples/catalog-starter").resolve()),
    cache_root=Path("/tmp/edgereco-cache"),
    verifier=Ed25519Verifier.from_public_bytes(
        Path("examples/keys/public.key").read_bytes()
    ),
)

query = "something for my aching back"
keyword = engine.keyword.search(query, k=30)                             # word matching
vector = engine.vector.search(engine.encoder.encode_query(query), k=30)  # meaning matching

print("keyword only:")
for pid, _ in keyword[:3]:
    print("   ", engine.by_id[pid].title[:60])

print("keyword + meaning, fused:")
for pid, _ in reciprocal_rank_fusion(keyword, vector)[:3]:
    print("   ", engine.by_id[pid].title[:60])
```

Real output (1 January 2027):

```
keyword only:
    Vitalune Neck and Back Massager | 4 Heads | 20 Speeds | Quie
    Vitalune Neck and Back Massager | 6 Heads | 20 Speeds | Carr
keyword + meaning, fused:
    Vitalune Neck and Back Massager | 4 Heads | 20 Speeds | Quie
    Wellspire Electric Heating Pad | Standard | Moist Heat Optio
    Vitalune Neck and Back Massager | 6 Heads | 20 Speeds | Carr
```

`EDGEPROC_ALLOW_MODEL_DOWNLOAD=1` lets edge-proc download the 23 MB language model once.
Without it, edge-proc refuses to touch the network and stops with `ModelNotLocalError`.
To use a model you already have, set `EDGEPROC_MODEL_PATH` to its folder instead.

## Hybrid search

Two retrieval methods run side by side and get merged.

**BM25** is the classic keyword score: it ranks products by how well their words match
the query's words. It is why "Bose QuietComfort Earbuds" comes back for "earbuds".

**Vector search** catches meaning. Each product title is turned into an **embedding**, a
list of numbers that places similar meanings close together. The query gets the same
treatment. The Python runtime searches with **FAISS**. The browser queries **SQLite +
sqlite-vector** running in a dedicated Worker with its database kept in OPFS (the
browser's private per-site file storage). A catalog of more than 16,700 products is cut into
several SQLite files, called shards: 64 for the demo's **1,000,000 products**, 1.2 MB each on
average. Each search opens the few nearest in meaning, and up to two more when its words are
not found there
(see [Which shards a search opens](ARCHITECTURE.md#which-shards-a-search-opens)).

The two lists are merged with **Reciprocal Rank Fusion** (RRF), which combines lists by
position rather than by score, so neither method's scale can drown out the other:

```
rrf_score = Σ 1/(k + rank_i)   summed over each method's rank for an item
```

## Session-aware re-ranking

After search, results are re-ordered for this shopper. Every interaction raises a
per-session affinity for the product's category, tags and brand, by a weight that grows
with intent:

| event | category | tag | brand |
|---|---|---|---|
| view | +0.02 | +0.01 | +0.02 |
| click | +0.10 | +0.05 | +0.08 |
| favorite | +0.20 | +0.10 | +0.15 |
| cart | +0.25 | +0.12 | +0.20 |

Affinities stop at 1.0. The last 50 viewed products carry a repetition penalty so the
row keeps showing new things. Each candidate is then scored:

```
score = retrieval
      + popularity_weight·popularity
      + category_weight·category_aff
      + tag_weight·tag_aff
      + brand_weight·brand_aff
      + freshness_weight·freshness
      + similarity_weight·similarity
      + cooccurrence_weight·cooccurrence
      − repetition_penalty_weight·was_recently_viewed
```

Assay (the scoring library) runs those nine terms in exactly that left-to-right order in
64-bit floats. The seven positive signals are weighted per strategy, retrieval has
weight 1, and repetition is the only subtraction. None of this touches the network: a
click updates the profile in the browser and the row re-orders on the spot. The activity
log stays in this browser until **Reset taste** clears it.

## Ranking is data, not code

The weights are not compiled in. They travel inside the signed catalog as
`ranking_config.json`, next to the "customers also bought" map (`cooccurrence.json`).
Retuning ranking means republishing data, with no code change, and both the Python and
browser halves pick it up on their next sync.

`RankingConfig` and `DEFAULT_RANKING_CONFIG` are not re-exported from any
`__init__.py`, so import them from their module:

```python
from edgereco.reco.ranking_config import RankingConfig, DEFAULT_RANKING_CONFIG

w = DEFAULT_RANKING_CONFIG.scoring_weights
print("popularity", w.popularity, "| category", w.category, "| tag", w.tag)
print("brand", w.brand, "| freshness", w.freshness, "| repetition", w.repetition_penalty)
print("strategies:", ", ".join(sorted(DEFAULT_RANKING_CONFIG.strategies)))

# Retune: a store that wants brand loyalty over raw popularity.
tuned = DEFAULT_RANKING_CONFIG.model_copy(
    update={"scoring_weights": w.model_copy(update={"brand": 0.30, "popularity": 0.20})}
)
print("tuned brand:", tuned.scoring_weights.brand)
print("valid config:", isinstance(tuned, RankingConfig))
```

Real output:

```
popularity 0.4 | category 0.2 | tag 0.15
brand 0.1 | freshness 0.1 | repetition 0.25
strategies: also_bought, because_viewed, for_you, frequently_bought_together, new_arrivals, similar_items, trending
tuned brand: 0.3
valid config: True
```

`RankingConfig` has four fields: `scoring_weights: ScoringWeights`,
`interaction_weights: InteractionWeights`, `schema_version: int` (currently 3), and
`strategies: dict[str, Strategy]`, the seven named strategies above, one per row on the
storefront.

`ScoringWeights` requires `popularity`, `category`, `tag`, `brand`, `freshness` and
`repetition_penalty`, and defaults `similarity` and `cooccurrence` to `0.0`, so an older
catalog reduces to the original formula exactly. Every weight must be `>= 0`, so a bad
weight in a signed config fails validation instead of quietly ranking badly:

```
ValidationError: Input should be greater than or equal to 0
  [type=greater_than_equal, input_value=-1.0, input_type=float]
```

## Where the shopper's data lives

No user data leaves the device. The shopper's clicks, views, favorites and cart adds are
stored only in a `taste_events` table in the shopper's own SQLite database (`edgereco-user`) inside their browser
(timestamp, event type, product id; the newest 500). Nothing is sent to or stored on any
server or cloud, and there is no command that collects it. **Reset taste** or clearing
the site's data wipes it. Export/import is not built yet.

The "customers also bought" map (`cooccurrence.json`) is catalog data. The publisher
builds it once from a session log; the shipped demo uses labeled synthetic baskets
(`backend/examples/source/demo_sessions.jsonl`, via
`scripts/rebuild_example_bundle.py`). It is never recomputed from real shoppers.

## Server-side variant: publish, sync, serve

The optional API server (FastAPI) is the same engine run on a server. The browser demo
does not use it. To reproduce the whole delivery loop with the CLI:

```bash
cd backend
uv sync --group dev --reinstall-package assay-engine

# 1. build a products.jsonl from a catalog CSV (same columns as examples/source/catalog.csv)
uv run edgereco build-catalog products.csv /tmp/staging/products.jsonl

# 2. build the vector index into the staging dir (the build machine may fetch the
#    embedding model; edge-proc refuses to unless told, or use EDGEPROC_MODEL_PATH)
EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 uv run edgereco index /tmp/staging /tmp/staging

# 3. sign and publish a content-addressed catalog origin. --server keeps the list whole,
#    as the server loads it; without it the list is cut into files for a browser
uv run edgereco bundle /tmp/staging /tmp/origin examples/keys/private.key \
    --catalog-id amazon-demo --version v1 --server

# 4. serve by syncing that origin (a filesystem path works too) and verifying the key
EDGERECO_BUNDLE_BASE_URL=/tmp/origin \
EDGERECO_VERIFY_KEY_PATH=examples/keys/public.key \
EDGERECO_BUNDLE_CACHE_DIR=/tmp/bundle-cache \
EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 \
    uv run edgereco serve /tmp/staging /tmp/staging --port 8000
```

The committed `backend/examples/catalog-starter/` is already such an origin (504 products),
so step 4 alone, pointed at it, serves demo data. The demo's 1,000,000 products in
`backend/examples/catalog/` are published for browsers only. The demo's private key is not
committed; generate your own key pair as shown in
[QUICKSTART.md](QUICKSTART.md#5-put-your-own-products-in-the-store). That page also shows
how to fill a browser store, and [how many products fit](QUICKSTART.md#how-many-products-fit).

## CLI

```
edgereco build-catalog INPUT.csv OUTPUT.jsonl           # catalog CSV -> products.jsonl
edgereco preprocess INPUT.csv OUTPUT_DIR [--limit N]    # CSV with imgUrl/productURL/stars/reviews columns -> jsonl + manifest
edgereco index STAGING_DIR INDEX_DIR                    # build the vector/ index
edgereco bundle STAGING_DIR ORIGIN_DIR PRIVATE_KEY [--sequence N] [--server]
    # cut into files for a browser, sign, publish; N defaults to latest+1.
    # --server publishes the list whole instead, for `edgereco serve`.
edgereco serve CACHE_DIR INDEX_DIR [--host HOST] [--port PORT]
    # with EDGERECO_BUNDLE_BASE_URL + EDGERECO_VERIFY_KEY_PATH set, syncs + verifies a
    # signed bundle from that origin instead of reading the flat CACHE_DIR/INDEX_DIR.
edgereco search QUERY CACHE_DIR INDEX_DIR [--limit N] [--category CAT] [--json]
    # reads a flat preprocess-style dir (products.jsonl + manifest.json + vector/).
    # To search a signed bundle, sync it first, as in the Python example above.
```

`uv run edgereco --help` lists the same commands.

## Configuration

Both halves run on safe defaults, so configuration is opt-in. To see every setting, copy
the example files (nothing in them is a secret):

```bash
cp backend/.env.example backend/.env     # EDGERECO_* recommender + DEMO_* API vars
cp frontend/.env.example frontend/.env   # VITE_BUNDLE_BASE_URL + test tooling
```

Vite loads `frontend/.env` automatically. The backend reads `EDGERECO_*` from the
process environment, so export them first (`set -a && source .env && set +a`) or pass
them inline as in the steps above.

The settings that change what a shopper's browser does (read at build time):

| Variable | Default | What it changes |
| --- | --- | --- |
| `VITE_BUNDLE_BASE_URL` | `bundle` in the static build (same origin) | Where the signed catalog is fetched from. The public key is always read from the app's own origin, never from here. |
| `VITE_BUNDLE_ID` / `VITE_BUNDLE_CHANNEL` | `amazon-demo` / `stable` | The catalog identity the browser expects. Keep them stable, or returning shoppers refuse the new release. |
| `VITE_BASE` | `/` | The path the app is served under (for example `/<repo>/` on a GitHub Pages project site). |

Server-side secrets never go in the committed copies: the signing key
(`backend/examples/keys/private.key`) is gitignored. The recommender's `EDGERECO_*` settings
(model, `EDGERECO_RRF_K`, search limit, bundle URL and verify key) are listed in
[`backend/.env.example`](../backend/.env.example).

## Data and attribution

The repo ships two different catalogs:

| Catalog | Path | What it is |
| --- | --- | --- |
| Demo data | `backend/examples/catalog/` | A committed, signed 64-shard bundle of 1,000,000 products across 12 categories, so re-ranking visibly personalizes. The live storefront and the offline demo use this. |
| Synthetic API fixture | `backend/demo_server/catalog/products.jsonl` | 300 made-up products with made-up brands, used only by the optional FastAPI server. |

The demo products are made from a public 2023 dataset of Amazon listings, plus 720 products written for this project. EdgeReco is not connected with Amazon or with any brand shown.

`scripts/generate_catalog.py` writes our own products: it assembles titles, feature bullets,
prices and ratings from the committed vocabulary in
`src/edgereco/catalog/synthetic_vocab.json`, and the same seed always gives the same file.
`scripts/build_1m_catalog.py` then combined 720 of them with the listings, copied those
into color, size and pack variants, and signed the bundle. Exact counts, sources and
licenses are in
[NOTICE](../NOTICE).
