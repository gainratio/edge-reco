# Quickstart

Goal: clone the repo, gate both subprojects, then run the headline demo storefront end-to-end. Ten minutes.

## Prereqs

- Python 3.13+
- [`uv`](https://docs.astral.sh/uv/) (`brew install uv` or `curl -LsSf https://astral.sh/uv/install.sh | sh`)
- Node ≥ 22.12 (required by Vite 8)
- Docker (only for the headline demo)

## Clone and go

Clone **just this repo** — that's all you need. The Python backend pulls
[`edge-proc`](https://github.com/gainratio/edge-proc) (`>=0.5.0`) and
[`edgeproc-core`](https://github.com/gainratio/edgeproc-core) (`>=0.4.3`) from PyPI, and
`uv.lock` pins the exact releases, so `uv sync` resolves everything automatically:

```bash
git clone https://github.com/gainratio/edge-reco
cd edge-reco/backend && uv sync     # edge-proc + edgeproc-core from PyPI
```

> **Co-developing the substrate?** If you want to hack on edge-proc or
> edgeproc-core alongside edge-reco, clone the three repos side-by-side and
> switch to local path sources — uncomment the two `path = ...`
> lines in `backend/pyproject.toml`'s `[tool.uv.sources]` (the comments there
> document the exact swap). This is the *optional* co-developer path; the default
> above needs none of it.
>
> ```text
> ~/dev/oss/
> ├── edge-reco/
> ├── edge-proc/
> └── edgeproc-core/
> ```

## 1. Backend gate (Python)

```bash
cd backend
uv sync --group dev
uv run pytest --cov=edgereco --cov-fail-under=90    # full suite + coverage gate
uv run ruff format --check .
uv run ruff check .
uv run mypy src
uv run xenon --max-absolute A --max-modules A --max-average A src    # complexity gate
```

If all five are green, the Python tier is healthy. (Or run them as one task:
`uv run poe gate`. A separate `uv run poe audit` runs `pip-audit` against the
dependency lock — it needs the network, so it lives in its own Security-audit
workflow. It stays honestly red while any known CVE in the dependency tree has no
released fix, with no suppressions — every finding is fixed by a version floor, not
silenced. (CVE-2025-3000 in torch, the one advisory ever ignored, is now fixed by
the `torch>=2.12.1` floor; the `--ignore-vuln` flag has been dropped.))

## 2. Frontend gate (pnpm workspaces)

`@gainratio/browser` comes from npm with a caret range (`^0.4.2`) in both
workspace manifests; `pnpm-lock.yaml` pins the exact release CI tested. No sibling checkout or copied source
is required.

```bash
cd ../frontend
pnpm install                                    # resolves the whole workspace
node app/scripts/download-model.mjs             # one-time: sha256-pinned local embedding model (the parity tests embed with it; CI fetches it the same way)
pnpm -r run lint                                # biome on app + package
pnpm -r run typecheck                           # tsc -b on both
pnpm -r run test                                # vitest on both
pnpm -F frontend run build                      # prove the workspace link resolves
```

The pnpm workspace is rooted at `frontend/`; the SPA lives in `frontend/app/` and EdgeReco's product engine in `frontend/packages/edgereco-browser/`. Both consume the same `@gainratio/browser` release from npm.

## 3. Run the demo (backend-free, in-browser)

**Turnkey — starts everything and opens your browser:**

```bash
poe demo               # from the repo root — edge + Vite SPA on free ports, opens your browser
# or, without a global poe install:
cd backend && uv run poe demo
```

`poe demo` brings up the Caddy edge, installs the frontend deps on first run, starts
the Vite dev server, and opens the storefront in your browser. Ctrl-C tears the edge
back down. (Needs Node, pnpm, and Docker; the `uv run` form also uses the
`uv sync --group dev` from step 1.) The repo-root `poe demo` reads `poe_tasks.toml`;
the `backend/` form reads the same task from `backend/pyproject.toml`.

**Alternative — fully containerized (Docker only, no Node/pnpm):**

```bash
cd frontend
docker compose up --build
```

Then open **http://localhost:5174** manually — unlike `poe demo`, this path does not
auto-open a browser. Once the tab loads (either path) you'll see the intro landing
page — click **Try it in the demo store** to watch the boot screen step through:

1. *Syncing the signed bundle* — pulled from the Caddy edge (`:8081` on the
   Docker-only path; `poe demo` allocates a free port per run).
2. *Reassembling the index* — into OPFS.
3. *Loading the model* — transformers.js fetches `Xenova/all-MiniLM-L6-v2`.

Then the 1,000,000-product demo store (12 categories across 64 IVF-TurboQuant shards; [NOTICE](../NOTICE) says where the products come from). Click a few products in one category: the "Recommended for you" rail visibly re-ranks toward that category, **no network round trip per click**. The home page also stacks *Trending* and *New arrivals* rails; click into any product to open its product page (a `#/p/<id>` history entry — browser Back stays in the app) with *Similar items*, *Because you viewed*, *Customers also bought*, and *Frequently bought together* — all seven rails are named strategies carried in the signed bundle (`ranking_config.json` + `cooccurrence.json`), computed in-tab. Your taste survives a reload too: interactions land in a small on-device log (OPFS, product ids only, newest 500) that replays through the same fold at boot — press **Reset taste** next to the For-You badge to clear it. Stop `origin` + `edge` and reload: cached shards in OPFS and the cached model keep working offline — personalization included.

## 4. Iterate on the SPA locally

Without rebuilding the full Docker stack:

```bash
cd frontend
make install     # one-time: pnpm workspace deps
make dev         # edge (docker) + Vite dev server (foreground)
```

`make dev` boots the Caddy edge in the background, then runs the Vite dev server on `:5174`. Ctrl-C tears the edge down. See `frontend/Makefile` for the full target list.

## 5. Put your own products in the store

You need the packages from steps 1 and 2. The store opens what these steps make: a test runs
them word for word and then searches in the result.

Make a folder `my-store` in your home folder. It is outside the repository because your key
will live there too. Save your products in it as `products.csv`. Three are enough to try it:

```csv
asin,title,about_item,breadcrumbs,brand_name,price_value
LAMP-1,Clip-On Reading Light,A small lamp that clips onto a book.,Home › Lighting,Brightwell,15.00
BAG-1,Insulated Lunch Bag,Keeps food cold for four hours.,Kitchen › Food Storage,Haverly,24.00
SOCK-1,Merino Wool Hiking Socks,Thick and soft. Keeps your feet dry on long walks.,Clothing › Socks,Northfold,18.50
```

`asin` is your product number. Each product needs its own, made of letters, digits, `.`, `-`
and `_`. `breadcrumbs` says where the product sits in your store, with `›` between the steps.

Make your keys. You do this only once:

```bash
cd backend
uv run edgeproc keygen --out ~/my-store/keys
```

`private.key` signs your files. Keep it secret and keep a copy. `public.key` goes on your
website, and the shopper's browser uses it to check that the files come from you.

Now turn the list into signed files. Run these three commands again each time your products
change:

```bash
uv run edgereco build-catalog ~/my-store/products.csv ~/my-store/list/products.jsonl
EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 uv run edgereco index ~/my-store/list ~/my-store/list
uv run edgereco bundle ~/my-store/list ~/my-store/files ~/my-store/keys/private.key
```

The second command works out what each product is about. It downloads the language model the
first time.

Build the store:

```bash
cd ../frontend
pnpm -F frontend run build:pages
```

Put your files in it, in place of the demo's. The pictures are copied too, because the store
loads them from `/images` on your own website:

```bash
cd app
rm -rf dist/bundle dist/bundle-delta dist/bundle-starter dist/images
cp -R ~/my-store/files dist/bundle
cp ~/my-store/keys/public.key dist/public.key
cp -R ~/my-store/list/images dist/images
```

Now open it:

```bash
pnpm exec vite preview --port 4174
```

Go to http://localhost:4174. The front page is still the demo's, but the button **Try it in
the demo store** opens your products now. Search for `something warm for my feet`. The hiking
socks come first.

### How many products fit

A store holds about 700,000 products with short descriptions, or a million without. Short means
some 200 letters. The limit comes from the shopper's browser, which takes up to 512 MB,
unpacked. `edgereco bundle` refuses a bigger list and says why, so you find out before your
shoppers do.

You don't have to do anything for a long list. `edgereco bundle` cuts it into files of up to
16,700 products and puts products that mean similar things together. A shopper downloads the
first file to browse, and a few more for a search, five at most. So with up to about 50,000
products a search looks at every one, and in a longer list at the files that fit it best. With
5,000 products the whole list is one file, and takes 1 MB to download.

In a store of several files, the address of a product page names the file that the product is
in. So it can change when you publish a new list, and the old address then opens the front of
the store. As long as the number of files stays the same, 1 or 2 in 100 products get a new
address. When the list needs one more file, more than half do.

### Rebuild the demo's own list

To regenerate `examples/source/catalog.csv` itself, run the synthetic catalog
generator. It is deterministic (same seed, same bytes) and uses only the committed
vocabulary in `src/edgereco/catalog/synthetic_vocab.json`, with no downloads:

```bash
uv run python scripts/generate_catalog.py
uv run python scripts/gen_demo_sessions.py
uv run python scripts/rebuild_example_bundle.py --from-source   # needs examples/keys/private.key
```

## 6. Run as an API server (optional)

For server-side recommendations instead of in-browser. The server reads your list whole, so
publish it once more with `--server`, into a folder of its own:

```bash
cd backend
uv run edgereco bundle ~/my-store/list ~/my-store/server-files ~/my-store/keys/private.key --server
EDGERECO_BUNDLE_BASE_URL=~/my-store/server-files \
EDGERECO_VERIFY_KEY_PATH=~/my-store/keys/public.key \
EDGERECO_BUNDLE_CACHE_DIR=/tmp/edge-cache \
EDGEPROC_ALLOW_MODEL_DOWNLOAD=1 \
    uv run edgereco serve /tmp/staging /tmp/staging --port 8000
```

The server embeds queries itself, so it needs the embedding model too:
`EDGEPROC_ALLOW_MODEL_DOWNLOAD=1` lets it fetch the model once, and
`EDGEPROC_MODEL_PATH=/path/to/model` loads a local copy with no model egress. With
neither set it exits with `[config.missing]` and names both.

Or use the alternative API-server launcher with the demo's CORS + browse route:

```bash
cd backend
uv run python -m demo_server.serve
```

That's the FastAPI variant of the same engine, on `:8000`.

## Next steps

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system context, request lifecycle, module map, parity contract.
- [`DEPLOY.md`](DEPLOY.md) — backend-free in-browser vs edge-origin API server.
- `frontend/README.md` — storefront walkthrough, screenshots, e2e tests.
