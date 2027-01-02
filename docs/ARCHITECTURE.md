# Architecture

EdgeReco runs a store's recommendation engine on the shopper's device instead of in the cloud — so serving cost stops scaling with traffic and there's no backend to overprovision for Black Friday. Architecturally it's a hybrid product-discovery engine that runs **the same pipeline on the server and in the browser**. The headline demo storefront runs entirely in the tab; the FastAPI runtime is the same engine packaged as an API server. One source of truth, two execution shapes.

Three pieces, composed from a shared browser Lego:

- **`backend/`** — Python build-side. Catalog ingest, embedding, SQLite + vector bundle build, signed-bundle publish.
- **[`@gainratio/browser`](https://github.com/gainratio/edgeproc-browser)** — the standalone browser substrate: signed-bundle sync into OPFS, integrity, Worker transport, and vector adapter contracts.
- **`frontend/packages/edgereco-browser/`** — `@edgereco/browser`. EdgeReco's transformers.js embedder, hybrid search, ranking, and session logic composed over that substrate.
- **`frontend/app/`** — the EdgeReco React storefront. Thin UI over `@edgereco/browser`; no app server in the request path.

The cross-cutting substrate is **[edge-proc](https://github.com/gainratio/edge-proc)** — a content-addressed, signed-bundle sync engine, plus the BM25 ⊕ vector → RRF retrieval primitives both tiers run. EdgeReco uses it to ship the prebuilt index from the build host to every edge / device, fail-closed on signature, and to do the local retrieval once the bundle is resident. **This is what makes on-device search possible** — EdgeReco is the product brain (scoring formula, session signals, reranker) layered on top.

The whole system is four repositories that compose as one stack:

| Repo | Role |
| --- | --- |
| [**edge-reco**](https://github.com/gainratio/edge-reco) (this repo) | the product brain — scoring formula, session signals, session-aware reranker, the EdgeReco demo storefront. |
| [**edge-proc**](https://github.com/gainratio/edge-proc) | the reusable local-compute substrate — signed bundle sync, content-addressed OPFS/CAS cache, fail-closed Ed25519 + SHA-256 verification, BM25 ⊕ vector → RRF retrieval. |
| [**edgeproc-browser**](https://github.com/gainratio/edgeproc-browser) | the reusable browser substrate — signed sync, OPFS/CAS, Worker transport, integrity, and swappable vector indexes. |
| [**edgeproc-core**](https://github.com/gainratio/edgeproc-core) | the vector-partitioning protocol edge-proc builds its local vector index on (formerly `shared-libs-python`). On PyPI as [`edgeproc-core`](https://pypi.org/project/edgeproc-core/). |

The backend installs `edge-proc` and `edgeproc-core` from PyPI (`uv.lock` pins the exact releases), and the frontend installs `@gainratio/browser` from npm (`^0.4.2`, locked in `pnpm-lock.yaml`) — see [`GETTING_STARTED.md`](GETTING_STARTED.md). You only clone edge-reco. [privacy-core](https://github.com/gainratio/privacy-core), by the same author, is unrelated: it redacts personal data from AI prompts and is not part of this stack.

## System context

```mermaid
flowchart TB
  subgraph publish["Publish side — Python, runs in CI"]
    build["edgereco build-catalog → index → bundle<br>SQLite files (FTS5 + 2-bit vectors) · ranking_config.json"]
    sign["Sign the latest pointer with Ed25519"]
  end

  subgraph serve["Static origin behind an edge cache"]
    origin["latest pointer — short TTL<br>manifest and chunk objects — named by sha256, immutable"]
  end

  subgraph consumers["Two execution shapes, one engine"]
    browser["Browser tier<br>@gainratio/browser sync → @edgereco/browser ranking"]
    api["FastAPI runtime — edgereco serve<br>same sync, same scoring formula"]
  end

  build --> sign --> origin
  origin --> browser
  origin --> api

  classDef pub fill:#f0e8f8,stroke:#9472b0,color:#171717;
  classDef cdn fill:#f8f0e8,stroke:#c2925a,color:#171717;
  classDef local fill:#e8f8e8,stroke:#5fa85f,color:#171717;
  class build,sign pub;
  class origin cdn;
  class browser,api local;
```

The publisher signs the bundle once. The CDN/edge serves immutable chunks and a short-TTL `latest` pointer. Both runtimes verify it against a pinned ed25519 public key. The browser opens the authenticated prebuilt SQLite files (FTS5 + 2-bit `sqlite-vector` embeddings) in dedicated Workers and keeps the first one in OPFS, duplicating 0 products or vectors in JavaScript memory. No browser FAISS or packed in-memory vector fallback exists. After sync, the runtime is offline-capable.

## Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant UI as Storefront UI
    participant Engine as Engine (same code, both tiers)
    participant BM25 as BM25 keyword index
    participant Vec as Vector index<br/>FAISS (Python) / SQLite (browser)
    participant Session as Browser-local taste profile

    UI->>Engine: search(query) or recommend(strategy, seed)
    par Retrieve
        Engine->>BM25: top-k by keyword
        BM25-->>Engine: ranked ids
    and
        Engine->>Vec: top-k by embedding
        Vec-->>Engine: ranked ids
    end
    Engine->>Engine: Fuse — Reciprocal Rank Fusion, k=60
    Engine->>Session: read category / tag / brand affinity
    Engine->>Engine: Rerank — ordered Assay formula
    Engine-->>UI: ranked products + Assay explanation + Avow config-provenance state
    UI->>Session: click / view / favorite / cart
```

A query goes through three stages, on whichever tier is running it:

1. **Retrieve** — BM25 (keyword) plus the tier's vector adapter — FAISS in Python, SQLite + `sqlite-vector` in the browser — return top-k candidates over the same id space. For the browser the catalog is cut into SQLite files, called shards, of at most 16,700 products with pre-quantized 2-bit `TurboQuant` vectors: one file for a small shop, 64 files of about 1.2 MB, compressed, for the demo's **1,000,000 products**. Each query opens only a few of them, on demand (see [Which shards a search opens](#which-shards-a-search-opens)).
2. **Fuse** — Reciprocal Rank Fusion (`rrf_score(d) = Σ 1/(k + rank_i)`) merges the two lists without depending on raw scores.
3. **Rerank** — the session-aware scorer applies the published formula.

Same pipeline in `backend/src/edgereco/search/` and `frontend/packages/edgereco-browser/src/engine/`. Keyword scoring differs (rank_bm25 in Python, SQLite FTS5 `bm25()` in the browser), so search results match on top-1 and at least 80% of the top-10, not exactly; see the Browser tier section. The browser tier is parity-tested against the Python tier over identical bytes from the signed bundle (parity fixtures generated by `backend/scripts/gen_*_fixture.py`). Generic sync and storage behavior is owned and tested once in `edgeproc-browser`.

### Which shards a search opens

A sharded catalog is searched a few shards at a time (`shardedCatalogueDb.ts`):

1. **By meaning.** Every search opens the home shard and the one to three shards whose
   centre (`ivf_centroids.f32`) is nearest to the query's embedding, within a cosine margin
   of 0.14. The page is ranked from these. A store with no more than three shards besides
   home is opened whole, so up to about 50,000 products a search looks at every one. A
   product unlike the rest of its shard is far from that shard's centre, and would stay out
   of reach.
2. **By words, only when the meaning did not find them.** If no product found holds every
   word typed in its name and brand, the search opens the shard the words point to. If that
   has no such product either, it opens the next one and stops there (`WORD_NPROBE = 2`).
   Products that hold every word go above the page, which otherwise stays as it was. A typed
   word that no product in the catalog holds, such as a typing mistake, is left out.

Meaning alone is not enough to find a product by its name. To the language model a typed
name looks like thousands of similar products, so the shard that holds it often stayed
closed. Its words nearly always point straight at it.

Where the words point is read from `shard_words.bin`, a signed file in the bundle that says
how many products in each shard hold each word. The score is **GlOSS** (Gravano,
García-Molina and Tomasic, 1999), the number of products in the shard that should hold every
word typed: products × share holding word 1 × share holding word 2, and so on. A brand name
decides. A word that is everywhere, such as "inch", changes little.

- **How the table is built.** Publishing with `ivf_shards` writes it
  (`catalog/shard_words.py`), so a rebuilt catalog always carries a matching table. It is
  read from each shard's own FTS5 index, so words are split exactly as the search splits
  them. A cell is one byte on a logarithmic scale, which makes the score a sum. The table
  grows with the number of different words, not with the number of products.
- **When it is downloaded.** When a search first needs the second step, checked like every
  other bundle file, then kept in memory. Most searches never ask for it, and opening the
  store does not wait for it.
- **Without it.** In a bundle published before the table existed, the search goes by meaning
  alone. The same goes for a table that is out of reach or arrives damaged: the search says
  so in the browser's console, and the next one that needs the table asks for it again.

**How a list is cut into shards.** `edgereco bundle` keeps up to 16,700 products in one shard
(`catalog/split_store.py`). It cuts a longer list across the direction in which its vectors
differ most (the first principal component), and each part again until the parts fit. So
products that mean similar things share a shard, also in a list without good categories. The
home shard holds what the page shows before a search: the 60 most popular products of each
department and the 60 newest. The demo's shards were made by spherical k-means
(`catalog/turboquant.py`).

Only the browser searches shards. The Python runtime searches one index of the whole catalog.

### Recommendation candidate pool

`/recommend` has no query, so instead of Retrieve→Fuse it selects a candidate pool, then reranks it with the same scorer (`reco/pool.py`, mirrored in `poolSelection.ts`):

- **Cold** (empty session profile) → the popularity top-N. Unchanged legacy behavior.
- **Warm** (the session has clicked things) → the products **matching the session's category/tag/brand affinity**, so "Recommended for you" reflects demonstrated interest. The rerank then orders those matches by the full formula (popular-within-your-interests first). Popularity backfills only when there are fewer than `limit` matches.

This is a standard two-stage recommender (retrieve-by-affinity → rank-by-score). The scoring *formula* is unchanged; only candidate *selection* differs cold vs warm. It is what makes clicking a few products visibly shift the rail toward that category in the demo.

### Recommendation strategies (the rails)

A **strategy** is a named pair — *candidate policy* + *scoring weights* — carried in the signed bundle (`ranking_config.json`, typed `Strategy` in `reco/ranking_config.py`). The engine exposes `recommend({ strategy, seed })` (defaults `strategy: "for_you"`) and `similar(productId)`; both tiers resolve the policy + weights from the synced config, so adding or retuning a rail is a **data republish, no code change**. The candidate policy is a closed enum — `affinity_first | popularity | freshness | vector_similarity | co_occurrence` — dispatched in `reco/pool.py` (mirrored in `poolSelection.ts`).

The seed bundle ships seven strategies:

| key | rail label | candidate policy | leans on | seed |
|---|---|---|---|---|
| `for_you` | Recommended for you | `affinity_first` (warm/cold) | the default weights, verbatim | — |
| `trending` | Trending now | `popularity` top-N | popularity | — |
| `new_arrivals` | New arrivals | `freshness` top-N | freshness | — |
| `similar_items` | Similar items | `vector_similarity` (kNN to seed) | similarity + popularity | product |
| `because_viewed` | Because you viewed this | `vector_similarity` (kNN to last-viewed) | similarity + light affinity | product |
| `also_bought` | Customers who bought this also bought | `co_occurrence` | co-occurrence + popularity | product |
| `frequently_bought_together` | Frequently bought together | `co_occurrence` (tighter cut, `co_occurrence_top_k: 3`) | co-occurrence | product |

`vector_similarity` is the one genuinely new retrieval primitive: an exact search by a product's stored vector (`nearest(product_id, k)` in both tiers, excluding the seed). Python reconstructs it from FAISS; the browser reads and searches it through the SQLite-vector Worker. Its candidates carry a per-candidate `similarity` (cosine to seed) that the scorer adds as `+ weights.similarity · similarity`; `co_occurrence` candidates carry a `cooccurrence` score added the same way. For every other strategy those two signals are absent/0. Assay still emits all nine ordered rows, so “How calculated” never hides a zero-valued term.

The **product-detail page (PDP)** that hosts the seed-based rails is **state-based, not routed**: `Storefront.tsx` flips a `view` between `{ kind: "browse" }` and a product view (`ProductDetail.tsx`), so there is no URL to deep-link to a missing route — the **no-404 property** of a static Pages deploy is preserved. Home stacks For You / Trending / New arrivals via `RailStack`; the PDP stacks Similar items / Because you viewed / Customers also bought / Frequently bought together. Each rail is guarded — an empty or throwing strategy is simply hidden — so a bundle that predates a strategy degrades gracefully to the rails it can serve.

### Co-occurrence ("customers also bought")

`cooccurrence.json` (`reco/cooccurrence.py`, typed `CooccurrenceMatrix`) is a sparse top-N item-to-item neighbour map. It is computed at **publish time**, not at serve time, and never from real shoppers' activity: from a publisher-supplied session log (the shipped seed uses labeled synthetic baskets, `backend/examples/source/demo_sessions.jsonl`), each interaction contributes its engagement weight (cart 4, favorite 3, click 1, view 0.2) to that product's per-session engagement vector, and a neighbour's score is the **cosine similarity** between two products' engagement vectors (high-intent baskets weigh more than passive views; self excluded, pairs symmetric, top-N kept). The result ships in the signed bundle as one more artifact; the `co_occurrence` strategies read the seed's neighbours as their candidate pool. The browser mirror (`cooccurrence.ts`) parses the **same verified bytes** and **fails closed** on a malformed-but-signed matrix (a non-finite neighbour score throws rather than feeding NaN into the scorer), keeping the two tiers byte-identical. It is parity-fixture-gated like the rest of the engine (see [Cross-tier parity](#cross-tier-parity)).

### Scoring formula

```
score = retrieval
      + w_popularity·popularity
      + w_category·category_affinity
      + w_tag·tag_affinity
      + w_brand·brand_affinity
      + w_freshness·freshness
      + w_similarity·similarity
      + w_cooccurrence·cooccurrence
      − w_repetition·was_recently_viewed
```

Assay 0.5 executes those terms in the displayed order with ordinary binary64
left-to-right arithmetic. Retrieval’s coefficient is 1; each strategy supplies all
eight remaining coefficients through its `ScoringWeights`. Avow signs only the static
formula probes plus the complete ranking-config hash. Personalized scores are never
signed.

Recently-viewed products get penalized; matching categories / brands / tags get amplified. Session affinity accumulates per click / view / favorite / cart event in the `SessionProfile`.

The retrieval term exists only on query search; recommendations have no query and
therefore use `personalized_score` only. On search, the fused RRF score is min-max
scaled over the results that cleared the relevance floor (best hit 1, weakest 0), so
retrieval runs from 0 to 1. That range is a mirrored engine invariant
(`SEARCH_RELEVANCE_WEIGHT = 1` in `reco/reranker.py` and `reranker.ts`), pinned in
both tiers and checked against the real q8 browser model. It is at least the sum of
the query-independent signals (popularity 0.4 + freshness 0.1), so those can reorder
near-ties but cannot push a strong match below a weak one.

Why it changed (2026-10-04): the old rule divided by the best hit and capped
retrieval at 0.20. RRF at k=60 is flat (rank 6 still scores about 0.9 of rank 1), so
retrieval moved by about 0.04 across a page while popularity moved by up to 0.4. The
query "stadium seat" led with car seat covers even though both retrievers put every
Stadium Seats product first.

One rule stands above the score: a product whose **whole name** was typed comes first
(`reco/word_match.py` and `wordMatch.ts`). Names are compared as people write them from
memory: case, accents and apostrophes do not count, a hyphen is a space, and "&" is "and".
The curly apostrophe a phone types is read as the plain one before the search starts,
because names and index hold the plain one.

The personalized weights are **not hardcoded** — they ride in the signed bundle as `ranking_config.json` (typed `RankingConfig`, `reco/ranking_config.py`); each named strategy carries its own copy of the same `ScoringWeights` shape (plus the optional `similarity` and `cooccurrence` terms, default 0). Both tiers read the weights off the verified config at sync time; `DEFAULT_RANKING_CONFIG` reproduces the values above and is the fallback for a bundle that predates the file. Retuning personalized ranking is therefore a **data republish** (re-sign a new `ranking_config.json`), not a code change — and parity holds because both tiers read the same signed bytes. Every weight is range-constrained `>= 0` (`Field(ge=0)`), and a `schema_version` gates the shape, so a tampered or negative weight in a signed config fails Pydantic validation fail-closed rather than silently skewing the ranking.

## Backend tier (Python)

`backend/src/edgereco/`:

| Module | Responsibility |
|---|---|
| `catalog/` | Ingest, normalize, and load product catalogs (`build-catalog`, `preprocess`, `loader`, `models`) |
| `embeddings/` | Sentence-transformers `all-MiniLM-L6-v2` encoder + FAISS `IndexFlatIP` build |
| `search/` | BM25 keyword search, vector search, hybrid (RRF) fusion |
| `reco/` | Session-aware reranker, scoring, signals (click/view/favorite/cart) |
| `api/` | FastAPI routes (`/search`, `/recommend`, `/catalog/info`, `/healthz`), CORS, deps wiring. There is no event route. |
| `edge/` | Signed-bundle sync (via edge-proc), publish, manifest, materialize |
| `cli.py` | Typer entrypoints (`build-catalog`, `preprocess`, `index`, `bundle`, `serve`, `search`) |
| `config.py` | Pydantic-settings: env-driven bundle URL / verify key / cache dir |

Publish-side: `edgereco bundle` cuts the indexed list into shards, cuts all files into chunks under GearCDC, writes each chunk under its sha256, builds a manifest, signs a `/latest` pointer. It refuses a list that is too big for a browser (`catalog/browser_limits.py`). With `--server` it publishes the list whole, with its FAISS index, for `edgereco serve`.

Serve-side (when running as API server): `edgereco serve` syncs the signed bundle (or reads a flat dir for tests), constructs the `ServiceContainer`, and exposes the FastAPI app. CORS allows the SPA's origin.

## Browser tier (`@edgereco/browser` over `@gainratio/browser`)

`frontend/packages/edgereco-browser/src/`:

```mermaid
flowchart LR
  app["Storefront React app<br>frontend/app/"]
  engine["Engine — searchEngine.ts<br>query embed → SQL → session rerank"]
  sync["Shared sync worker — @gainratio/browser<br>fetch latest, verify Ed25519,<br>diff the manifest, re-check every chunk's sha256"]
  embed["Embedder worker — embedderWorker.ts<br>transformers.js, all-MiniLM-L6-v2"]
  sqlw["SQL worker — @gainratio/browser/sql<br>SQLite: FTS5 bm25 + sqlite-vector,<br>RRF in one query"]
  opfs[("OPFS bundle cache<br>content-addressed chunks")]
  catdb[("OPFS catalogue pool<br>edgereco-catalogue SQLite DB<br>catalogue (rebuilt every boot)")]
  userdb[("OPFS user pool<br>edgereco-user SQLite DB<br>taste_events (shopper data)")]
  profile["Session profile<br>in memory, rebuilt from taste_events"]

  app --> engine
  engine --> sync
  engine --> embed
  engine --> sqlw
  sync -->|"atomic promote on success"| opfs
  opfs -->|"verified products + vectors"| sqlw
  sqlw <--> catdb
  sqlw <--> userdb
  engine <--> profile
  profile -->|"append click / view / favorite / cart"| sqlw

  classDef ui fill:#e8f4f8,stroke:#5b9bbf,color:#171717;
  classDef work fill:#f0e8f8,stroke:#9472b0,color:#171717;
  classDef store fill:#f8f0e8,stroke:#c2925a,color:#171717;
  class app,engine ui;
  class sync,embed,sqlw work;
  class opfs,catdb,userdb,profile store;
```

- **Sync substrate (`@gainratio/browser`)** — standalone Worker that fetches `/latest`, verifies ed25519 against a SPA-pinned public key, diffs the manifest against the OPFS cache, fetches missing chunks, re-checks every chunk's sha256, and atomically promotes the new version.
- **Embedder** — `Xenova/all-MiniLM-L6-v2` via transformers.js. Parity-tested against the Python encoder at cosine ≥ 0.99.
- **SQL Worker** — `@gainratio/browser/sql` runs SQLite (FTS5 + sqlite-vector) in its own Worker. `catalogueSql.ts` is the only file that talks to it; `catalogueDb.ts` holds the SQL. Keyword ranking is FTS5's `bm25()`, similarity is sqlite-vector's exact cosine scan, and RRF (`k=60`) is one SQL query.
- **Engine** — same pipeline shape as the backend (keyword + vector, RRF, session rerank), in TypeScript over that database. It does **not** reproduce Python's ranking exactly. Python scores keywords with `rank_bm25` (`BM25Okapi`: k1=1.5, b=0.75, negative IDF floored to 0.25 × the mean IDF, one bag of words split on whitespace). FTS5 hard-codes k1=1.2 and b=0.75, floors IDF at 1e-6, normalizes length per column, and tokenizes with `unicode61` (splits on punctuation, folds diacritics). Neither knob is reachable without a custom C auxiliary function compiled into the SQLite build. The measured contract, enforced by `hybridParity.test.ts`: the same top-1 result and at least 80% of the same top-10 for every fixture query, with the one query that orders differently named in the test.
- **Storage** — OPFS for the bundle cache (plus the library's IndexedDB anti-rollback floor) and a second OPFS pool for the catalogue database (`edgereco-catalogue`, catalogue tables rebuilt from the verified bundle on every boot; the in-memory fallback is used when OPFS is refused or another tab owns the database). The shopper's taste log is the `taste_events` table in a third OPFS pool, the user database (`edgereco-user`; timestamp, event type, product id; newest 500; `tasteStore.ts`). It is never rebuilt or deleted by a catalogue refresh, and it is the database a future export/import covers. SQLite is the only store for app data, and nothing in it leaves the device. When the database is in memory the storefront says the tab can't save activity and that it resets on reload. The session profile is in memory, rebuilt from the taste log on boot.
- **Worker boundary** — sync runs in a Worker so the UI thread is never blocked on a multi-MB bundle fetch.

The SPA consumes the private `@edgereco/browser` workspace package and the standalone `@gainratio/browser` npm dependency (caret range, exact version in the lockfile). No shared source or sibling checkout is required.

## Frontend tier (storefront SPA)

`frontend/app/`:

A React + Vite SPA over `@edgereco/browser`, which composes `@gainratio/browser`. The app boots through an intro landing page (its performance tiles quote a dated, recorded measurement of the live site — `src/metrics/live-measurement.json`, written by `pnpm run measure:live` in real Chromium — and its search-quality tiles quote held-out Assay IR evaluation from `src/metrics/relevance-measurement.json` through `src/metrics/landing-figures.ts`, with `landing-figures.test.ts` recomputing every tile from the raw records); once launched, the store shows a live `MetricsStrip` of real per-session numbers (recommend latency, backend calls, cold start, JS heap, catalog size). The home page is a 1,000,000-product catalog grid across 12 departments (served via 64 IVF-TurboQuant SQLite shards behind `centroids.f32`) with a search box and a `RailStack` of *For You* / *Trending* / *New arrivals* rails — the For You rail re-ranks live as the user clicks, favorites, adds to cart, or lingers; Trending / New arrivals are stable. Clicking a product opens the PDP (`ProductDetail.tsx`; a `#/p/<id>` hash history entry, no router library, so browser Back stays in-app and a reload restores the view) with its seed-based rails — *Similar items*, *Because you viewed*, *Customers also bought*, *Frequently bought together*. The taste itself is durable on the device: every folded interaction appends to an OPFS taste log (`src/signals/tasteLog.ts`, rolling 500-event window, no PII), boot replays it through the same fold with the bundle's `interaction_weights` to rebuild the profile, and a "Reset taste" control next to the For-You badge wipes log + profile back to baseline — still zero backend calls. The headline demo — `cd backend && uv run poe demo` (or `cd frontend && docker compose up` for a Docker-only run) — brings up the static signed-bundle origin + Caddy edge + the SPA; the browser does the search.

The SPA pins the verify public key (`public/public.key`) at build time — it never trusts the origin for the key. That trust root may be a raw 32-byte Ed25519 key or an `edgeproc.keyring/v1` JSON keyring (key rotation + revocation). The sync Worker and the ranking-proof check both parse it with `@gainratio/browser`'s `parseTrustRoot`, so the two readers always agree on its format.

The browser keeps the highest accepted `latest` pointer as an anti-rollback floor (OPFS + IndexedDB), even when the current key can't verify it. A publish must therefore keep `sequence` strictly increasing **across signing keys**, and keep `bundle_id` / `channel` stable. Rotate keys through a keyring trust root, never by swapping `public.key` (see [DEPLOY.md → Signing keys, the release `sequence`, and rotation](DEPLOY.md#signing-keys-the-release-sequence-and-rotation)). A shopper whose floor can't be satisfied sees a fail-closed integrity refusal. The boot screen then offers an explicit **Clear cached catalog and retry** (`EngineRuntime.clearBundleCache()`), which is never automatic. A rollback refusal gets a tampering warning and a second confirm click first. It clears only the synced catalog and its floor, then boots again.

Two cross-cutting layers run under the UI: an **i18n layer** (`i18next` + `react-i18next`, initialized in `src/i18n.ts` with bundled offline English catalogs under `src/locales/`, so every user-facing string resolves through `t()`), and a **canonical-errors layer** ([`@gainratio/errors`](https://www.npmjs.com/package/@gainratio/errors), installed from npm, wired via `src/api/syncErrors.ts` — the one module that names the library — to classify bundle-sync failures into stable codes).

## Where edge-proc fits in

edge-proc is the **signed-bundle delivery substrate**. EdgeReco depends on it for two things:

1. **Publish** — `edgereco bundle` is a thin wrapper over `edgeproc publish`. Chunks → manifest → signed pointer.
2. **Sync** — both `ServiceContainer.from_synced` (Python) and `BrowserSync` (TypeScript) verify and pull bundles via the same content-addressed contract.

edge-proc itself is a generic library; EdgeReco is one possible consumer. It in turn builds its local vector index on the vector-partitioning protocol in **[edgeproc-core](https://github.com/gainratio/edgeproc-core)** — the bottom of the stack. See [edge-proc/docs/ARCHITECTURE.md](https://github.com/gainratio/edge-proc/blob/main/docs/ARCHITECTURE.md).

## Cross-tier parity

The two tiers are kept honest by three fixtures generated from the Python source of truth:

- `embedding_parity.json` — vectors for representative strings; the TS embedder must match each at cosine ≥ 0.99.
- `search_parity.json` — a synthetic query vector + the ordered top-k that Python returns over the real bundle's `embeddings.f32`.
- `hybrid_parity.json` — query strings + the full BM25 ⊕ vector → RRF → empty-session-rerank top-k from `/search`. Checked to the measured contract, not exactly: same top-1, at least 80% of the same top-k, and an explicit list of the queries that order differently (`hybridParity.test.ts`).
- `strategy_parity.json` — per-strategy `recommend({ strategy, seed })` top-k (the Phase-2 rails), so the browser's strategy dispatch + per-strategy weights match Python.
- `cooccurrence_parity.json` — the seed's co-occurrence neighbours + the `also_bought` / `frequently_bought_together` top-k, so the browser's co-occurrence math matches Python over the committed bundle's `cooccurrence.json`.

Regenerate via `backend/scripts/gen_*_fixture.py`. The product parity tests under `frontend/packages/edgereco-browser/src/engine/` consume them.

Freshness comparison preserves score and configuration sensitivity: every float
uses `rel_tol=1e-6` and `abs_tol=1e-12`, except the measured embedding-vector
paths (`query_vector[*]` and `items[*].vector[*]`), which permit at most `2e-7`
absolute ARM/x86 ONNX drift. IDs, ordering, counts, schemas, and all other values
that are not floats remain exact.

## Invariants (load-bearing rules)

- **Scoring formula** is the contract between the two tiers. The *weights* now live in the signed `ranking_config.json` (both tiers read them off the verified bundle), so retuning ranking is a data republish — no code edit. The scoring *math* (`scorer.py` ↔ the `@edgereco/browser` rerank module) is still mirrored code; change it on both sides together, and both unit suites and the parity fixtures must update.
- **Hybrid search**: BM25 + exact vector search + RRF, in that order. The vector implementation is FAISS on Python and SQLite + sqlite-vector/OPFS in the browser.
- **Found by name**: a product's whole name should open the shard that holds the product and put the product first, and a search whose words the meaning finds keeps the page it had. `findByName.test.ts` checks both on a small sharded catalog whose names differ by one word or number. On a large catalog a few names still miss: those made only of words that many shards hold, or cut off in the middle of a word.
- **Catalog sync**: signed, content-addressed, fail-closed on tampering. No exception. A browser keeps these files for a year, and that includes a copy damaged on its way. So when a piece of a shard or of the word table fails its check, the search fetches it once more past the browser's cache before it gives up (`fetchVerified` in `runtime.ts`). Guard: `damaged-files.spec.ts`, in real browsers.
- **Zero backend calls after sync**: once the bundle is local, the runtime is offline-capable. Don't introduce a runtime backend dep.
- **No user data leaves the device**: the shopper's activity lives only in the on-device SQLite `taste_events` table. There is no event route, uplink, collector or retrain-from-events. `frontend/app/src/storageBoundary.test.ts` keeps app data out of localStorage/sessionStorage/IndexedDB, `frontend/app/scripts/network-allowlist.test.mjs` fails the build if the app can reach a host outside its allow-list or opens a beacon/WebSocket/EventSource, and `backend/tests/unit/api/test_no_event_sink.py` fails if a `POST /events` route returns.
- **Ranking changes are data changes**: popularity and the `cooccurrence.json` neighbour map are set at publish time and republished as a re-signed bundle; both tiers pick them up on sync with no code change.

## Release reliability and performance contract

The browser release gate uses the committed 1,000,000-product 64-shard catalog, the real q8
MiniLM model, ONNX/WASM, signed-bundle sync, and headless Chromium. Budgets are
chosen from the demo promise (a short first-load screen, then visibly instant local
search), before measurement:

- cold launch to query-ready: **≤30 s**;
- ten warm realistic searches: **p50 ≤300 ms, p95 ≤750 ms**;
- steady Chromium JavaScript heap after those searches: **≤512 MiB**;
- post-ready search/recommend application backend calls: **0** and third-party
  requests during search: **0**. Remote catalog image URLs render as local editorial
  placeholders; Hugging Face, jsDelivr, fonts, and image CDNs are never contacted;
- engine Worker requests time out at **60 s** and first model embedding at **300 s**;
  crashes reject every pending request, and the boot UI exposes a tested Retry path;
- the optional API session store retains at most **10,000** sessions and expires a
  session after **1 hour** idle. API search/recommend request limits remain capped at
  100.

Run the measured browser contract with
`pnpm -C frontend -F frontend test:e2e:c1`; the search-quality spec prints boot,
p50, p95, and heap measurements and fails on any budget or egress regression. The
minified offline suite separately boots with model CDNs blocked, reloads after
network cutoff, and proves signed-cache recovery. Production health additionally
requires the exact-SHA and canonical-host checks in `.github/workflows/deploy.yml`.

## The pipeline at a glance

```mermaid
flowchart TB
  build["Your cloud<br>build + sign the catalog<br>1,000,000 products → 64 shards (79.0 MB signed bundle)"]
  sync["Download once, then check it<br>Ed25519 + SHA-256<br>any mismatch aborts the load"]
  engine["Search + rank in the tab<br>keywords + meaning → fuse → personalize"]
  recs["Results and recommendations<br>0 backend calls · works offline"]

  build -->|"one signed bundle, served by any CDN"| sync
  sync --> engine --> recs

  classDef cloud fill:#f0e8f8,stroke:#9472b0,color:#171717;
  classDef device fill:#e8f8e8,stroke:#5fa85f,color:#171717;
  class build cloud;
  class sync,engine,recs device;
```

Everything in green happens on the shopper's own device. Your cloud is touched only to
publish a new catalog, never to answer a search.

- **origin** serves a *signed, content-addressed bundle*: the prebuilt SQLite databases
  (the shards, 64 for the demo, holding the products, FTS5 index, and
  quantized 384-d `sqlite-vector` embeddings), the table of which shard holds which words,
  and the ranking weights. *Content-addressed*
  means every piece is named by the hash of its own bytes, so it can be cached forever and
  cannot be changed without detection. It is a `latest` version pointer plus immutable
  `manifest/<hash>` and `chunk/<hash>` objects. A committed 1,000,000-product 64-shard
  bundle lives in `backend/examples/catalog/` (~79.0 MB across 3,331 chunks on disk).
- **edge** is a Caddy reverse proxy (a small static web server standing in for a CDN)
  with the cache policy: immutable chunks cached forever, a short-lived pointer.
- **browser tier**: the storefront single-page app syncs the bundle (fetches it, checks its
  signature, stores it) into **OPFS** (Origin Private File System, the browser's private
  per-site disk). It verifies Ed25519 signatures and SHA-256 checksums against a key
  built into the app and aborts on any mismatch, loads the `all-MiniLM-L6-v2` model, and
  runs the whole pipeline in the tab. No application server is in the request path.
- **edgereco runtime (Python)**: the same engine as a FastAPI app for the server-side
  case. Same scoring formula, same sync and verify, same prebuilt index; the browser
  engine is tested for parity against it.

The Python side depends on [`edge-proc[localvec,bundles]`](../backend/pyproject.toml).
The browser side depends on the standalone
[`@gainratio/browser`](https://github.com/gainratio/edgeproc-browser) package for signed
sync, integrity checks, Workers, OPFS and vector contracts, while this repo's
[`@edgereco/browser`](../frontend/packages/edgereco-browser/) package owns only the
recommendation-specific embedding, search, ranking and session logic.

## Delivery and updates

The whole engine ships as static files: the app code, plus the signed bundle holding
prebuilt 4 KiB page-aligned SQLite databases (with products, FTS5 and
`sqlite-vector` indices already populated and vacuumed), the ranking weights and the "also
bought" map. The live demo serves all of it from Cloudflare Pages on its own origin; any
static host works.

Updates are a patch, not a re-download. Because each database is built with a 4,096-byte
page size (`journal_mode = DELETE`, `VACUUM`) and chunked with Gear-CDC, a localized catalog
edit modifies only the touched SQLite B-tree leaf pages while every surrounding chunk hash
stays identical. A client compares the new manifest with what it already has in OPFS and
fetches only the pieces that changed, reusing the rest (notably the unaffected SQLite pages
and vector rows). In the live EdgeReco storefront, clicking **⚡ Apply delta** switches from the
baseline catalog (`sequence: 40`) to the flash-sale delta overlay (`sequence: 41`, `/bundle-delta/`),
fetches only **2 changed chunks (42.9 KB)** while reusing **3,329 cached chunks** (99.94%
chunk reuse), and calls `EngineRuntime.syncUpdate()` to hot-swap the
SQLite database in place — without reloading the page, the 23 MB ONNX model, or the shopper's
`taste_events`. As [DEPLOY.md](DEPLOY.md) puts it: *"a one-line edit re-publishes one chunk;
every consumer fetches one chunk and reuses the rest."*

## Offline use and install

The storefront is a PWA (Progressive Web App: a site the browser can install like an app). After
the first visit it works with no network. A service worker precaches the app shell on
first load; the language model and its runtime stay in the browser's own caches. The
signed catalog is already in OPFS, and the service worker deliberately never touches it,
so its signature checks are unchanged.

Product photos are copied into the build and served from the demo's own address
(`/images/`), so browsing never tells an image CDN what you looked at. They are not
precached, so offline a photo shows only if the browser still has it cached. Search,
browsing and every recommendation row work without a connection.

`pnpm -F frontend test:e2e:offline` warms the app online, cuts the network, reloads, and
checks that the store still mounts and ranks. A second test serves the build with
Cloudflare Pages' reserved files withheld, which catches a missing service worker that a
plain local file server cannot see.

## Security and trust model

- **Checked:** the catalog's `latest` pointer, manifest and every chunk (Ed25519 signature
  and SHA-256 hashes) against the public key built into the app
  (`frontend/app/public/public.key`), never a key carried in the catalog. The ranking
  "why?" panel separately checks a signed ranking proof against the same key. The 23 MB
  model and its runtime are pinned by SHA-256 at build time.
- **Refuses rather than warns:** a bad signature, a hash mismatch, a truncated chunk, or
  an older release than one already seen (rollback) aborts the load and shows a sync
  failure. Nothing falls back to unchecked data. A stuck returning shopper gets an
  explicit **Clear cached catalog and retry** button; it never clears on its own.
- **Not protected:** a compromised app origin (it could replace both the code and the
  key), a compromised device or browser extension, or someone with access to the browser
  profile (the catalog is public and the taste log is readable locally). The model files
  are pinned but not covered by the catalog signature. A key revocation reaches a
  returning shopper one page load late; see
  [DEPLOY.md](DEPLOY.md#revocation-lag-the-service-worker-serves-the-trust-root-from-its-precache).
- **Check a release:** [`edge-reco.com/build.json`](https://edge-reco.com/build.json)
  names the exact deployed commit, version and catalog bundle. The Python example in
  [USAGE.md](USAGE.md) syncs and verifies the committed catalog against
  `backend/examples/keys/public.key`.

Full threat model and data inventory: [SECURITY-PRIVACY.md](SECURITY-PRIVACY.md).

## What the tests prove, and what they do not

| Claim | Backed by |
| --- | --- |
| Zero backend calls after sync, and no third-party CDN at runtime | `pnpm -F frontend run test:e2e:offline` (including `cold-blocked.spec.ts`, which boots the store with every external CDN blocked) |
| Works offline after one visit, including on the real host's rules | `test:e2e:offline` (`offline.spec.ts`, `pages-advanced-mode.spec.ts`) |
| A tampered catalog is refused in a real browser | `test:e2e:c1` (`sync.spec.ts`) |
| The browser engine returns the same results as the Python engine (search: same top-1 and ≥80% of the top-10, because keyword scoring differs) | parity fixtures under `frontend/packages/edgereco-browser/src/engine/__fixtures__/` and their tests |
| Cold start, search speed and memory stay inside release budgets | `test:e2e:c1` prints them for your machine and enforces the budgets above |
| The README screenshot is real | taken from a production build (`build:pages` + `vite preview`) of the synthetic catalog after searching "something for my aching back"; refresh it from edge-reco.com once this catalog is deployed |
| The README keeps its plain-English shape | [`backend/tests/unit/test_readme_contract.py`](../backend/tests/unit/test_readme_contract.py) |

They do not prove recommendation quality for your store or shoppers, behaviour on a
particular low-memory phone (no physical-device measurements yet), or that a displayed
result was computed from the signed ranking config.

## Known limits in detail

**Resource floor.** A first launch downloads a roughly 23 MB quantized language model and
a roughly 23 MB ONNX/WASM runtime, then uses more memory while compiling and running
them. The engine starts only after the shopper clicks Launch; simultaneous first
searches share one model load, a failed boot releases both Workers, and the release test
enforces cold-start, search and heap budgets. This is still a real cost on low-memory
phones and laptops, and no minimum device is claimed until physical-device measurements
exist.

**Bundle-sync verification is not displayed.** Signature checking runs on every sync and
a tampered file is refused. The implementation comes from the standalone
[`@gainratio/browser`](https://github.com/gainratio/edgeproc-browser) dependency; EdgeReco
keeps no private copy. What does not exist is a screen showing that sync outcome. The
landing page's "verify (Ed25519 + SHA-256, fail-closed)" step is static copy, not a live
result.

**The ranking proof is narrower than result truth.** The "why?" panel has two parts.
**How calculated (Assay)** shows the live formula for that result: every raw signal,
weight, contribution and the final score. **Config provenance (Avow)** reports whether
the publisher signature on a static `edgereco.ranking-proof/v1` payload verifies, whether
its hash matches the complete `ranking_config.json`, and whether its probes (one fixed
synthetic input per strategy, plus search) reproduce their signed outputs. That shows
which config and formula shipped, not that a displayed result was computed from them. It
never signs a shopper's personalized result and does not prove input truth, freshness,
fairness or quality. The committed catalog carries the older receipt shape, which the
browser labels **unavailable**, never verified; a v1 proof appears only after a catalog
republish with the maintainer key.

**The language model is not inside the signed catalog.** It ships as ordinary
same-origin static files (`/models/` and `/ort/`), each pinned to its content hash, so a
first visit fetches everything from the app's own address. Those files are not covered
by the catalog signature. The catalog format could carry the model, signed and patched
like the products; that is a possible next step.

**No origin-to-device handoff.** Because the same engine runs on both sides, a deployment
could serve recommendations from a server while the device downloads its copy in the
background, then switch over. That handoff is not built. Today the browser boot blocks
until ready, and the two shapes are separate deployment choices.

**Not planned yet:** folding the model into the signed catalog and the automatic server handoff are ideas, not scheduled work.

## When to use something else

| Option | Where it is the better choice | What you give up |
| --- | --- | --- |
| A hosted search/recommendation service (pay per query) | Tens of millions of products, merchandising dashboards, A/B testing, and a vendor who runs it | Cost that grows with traffic, and every keystroke crosses the network |
| Your platform's built-in keyword search | Shoppers only ever type product names | Meaning: "aching back" only finds titles that contain "back" |
| Your own search server (for example a vector database behind an API) | Tens of millions of products, or data that must never ship to the browser | A server to run, scale and pay for on the busiest day |
| EdgeReco | Up to ~1,000,000 products (single bundle up to 100k, sharded IVF-TurboQuant up to 1M), cost that doesn't grow with traffic, and offline use | A one-time download of the router/shards on first visit, and catalog shards are public |

## CI and release pipeline

`make gate` runs the backend `poe gate` and the frontend `pnpm gate`, the same commands
CI runs through Dagger:

```bash
dagger check                      # full check: same graph locally and on GitHub
dagger check backend-quality      # run one independently cached check
dagger check -l                   # list the checks
dagger call build --commit-sha "$(git rev-parse HEAD)" export --path /tmp/edge-reco-dist
dagger call release-preflight --commit-sha "$(git rev-parse HEAD)" # pinned Wrangler, no creds
```

Dagger owns the repository's release graph. EdgeReco keeps its product build, audits,
CodeQL, parity, browser journeys, signed bundle and model identity, and the live
zero-egress proof. Exact-SHA modules in `gainratio/ci` own the common repository checks,
artifact envelope, exact-green evidence and Cloudflare Pages delivery. GitHub workflows
only check out the source, select the protected `production` environment for
deployment, and call the pinned Dagger engine. See
[dagger-lego-adoption.md](dagger-lego-adoption.md). GitHub CodeQL Default Setup stays
enabled until the Dagger SARIF check is green on hosted pull requests and can replace it
without a coverage gap.

## Repo layout

- `.github/`: exact-head CI, security scans, and serialized Cloudflare deployment.
- `backend/`: Python project root (`pyproject.toml`, `uv.lock`).
  - `backend/src/edgereco/`: runtime: `catalog/` `embeddings/` `search/` `reco/` `edge/` `api/` `cli.py` `config.py`
  - `backend/features/`: Gherkin behaviour specs, decoupled from step implementations
  - `backend/tests/`: `unit/` `bdd/` `integration/` `e2e/`
  - `backend/deploy/`: `Dockerfile`, `docker-compose.yml`, Caddy edge config
  - `backend/examples/catalog/`: committed signed 1,000,000-product 64-shard bundle (`latest` + `manifest/` + `chunk/`)
  - `backend/examples/source/catalog.csv`: committed, reproducible build source (12 balanced categories)
  - `backend/examples/keys/public.key`: pinned Ed25519 verify key for the bundle
  - `backend/demo_server/`: optional FastAPI launcher (not in the main checks); ships the synthetic fixture
  - `backend/scripts/`: `curate_demo_catalog.py` and browser parity-fixture generators
- `frontend/`: pnpm workspace root (`package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`).
  - `frontend/app/`: EdgeReco React storefront (syncs and runs the engine in the browser)
  - `frontend/packages/edgereco-browser/`: `@edgereco/browser`, EdgeReco-specific embedding, hybrid search, ranking and session logic
- `docs/`: this file, `GETTING_STARTED.md`, `USAGE.md`, `QUICKSTART.md`, `DEPLOY.md`, `SECURITY-PRIVACY.md`

## Further reading

- [`GETTING_STARTED.md`](GETTING_STARTED.md) — developer setup, the full check, a first change.
- [`USAGE.md`](USAGE.md) — the Python library, CLI, where shopper data lives, and configuration.
- [`QUICKSTART.md`](QUICKSTART.md) — clone → run.
- [`DEPLOY.md`](DEPLOY.md) — backend-free in-browser vs edge-origin shapes.
- [`SECURITY-PRIVACY.md`](SECURITY-PRIVACY.md) — threat boundaries, data flow,
  egress, retention, and operator requirements.
- [`DEPLOY.md`](DEPLOY.md) — the artifact-distribution and bundle-lifecycle diagrams
  live there, next to the deployment shapes they describe.

All diagrams in this repo are inline Mermaid. There is no diagram build step and no
committed image to go stale: GitHub renders the fences natively, and a diagram edit
shows up as a readable diff in review.
