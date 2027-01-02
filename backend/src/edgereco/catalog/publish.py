"""Producer: build a signed, content-addressed bundle of a built catalog.

A thin domain wrapper over edge-proc's ``build_bundle``. Given a *staging dir*
(``products.jsonl`` + a saved FAISS ``vector/`` dir) and a private key, it writes
``catalog_meta.json``, reads every bundle file into ``{relpath: bytes}``, and lets
edge-proc chunk + sign + lay out the flat origin a device can ``sync_index``.

The bundle CONTRACT (what the consumer wave's ``from_synced`` relies on):

- ``products.jsonl`` — the catalog (preprocess output).
- ``vector/<faiss files>`` — the prebuilt FAISS index, verbatim, under ``vector/``
  (zero recompute on the edge).
- ``catalog_meta.json`` — domain metadata: ``catalog_id``, ``version``,
  ``embedding_model``, ``embedding_dim``, ``product_count``.
- ``ranking_config.json`` — the typed ranking weights (``reco.ranking_config``).
  Consumers read the scorer's weights from here; absent (a pre-config staging
  dir), the producer writes ``DEFAULT_RANKING_CONFIG``, the byte-identical legacy
  weights, so re-bundling never changes scores.
- ``ranking_receipt.json`` — EdgeReco's static ``edgereco.ranking-proof/v1``:
  the complete staged-config hash plus Assay formula probes for search and every
  strategy, sealed with Avow under the same publisher key as the bundle. It never
  contains personalized results. Regenerated every publish; legacy receipts are
  reported unavailable by v1 consumers.
- ``cooccurrence.json`` — the item-to-item co-occurrence neighbour map
  (``reco.cooccurrence``). Co-occurrence strategies read it; absent, the producer
  writes an empty matrix so older bundles degrade gracefully.

edge-proc stays generic (opaque files only); this module owns the domain shape.
"""

from __future__ import annotations

import errno
import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final, NamedTuple

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from edgeproc.bundles.cas import FilesystemCacheStore
from edgeproc.bundles.chunking import GearCDC
from edgeproc.bundles.manifest import VersionPointer, pointer_signing_bytes
from edgeproc.bundles.publish import build_bundle
from edgeproc.bundles.signing import Ed25519Signer, Ed25519Verifier, SignatureError
from filelock import FileLock, Timeout
from pydantic import BaseModel

from edgereco.catalog.browser_limits import LimitedChunker, refuse_too_large
from edgereco.catalog.product_image import ImageMode, localize_catalog
from edgereco.catalog.shard_words import SHARD_WORDS_NAME, build_shard_words
from edgereco.catalog.sharded_bundle import IVF_CENTROIDS_NAME, SHARDS_SUBDIR, shard_relpath
from edgereco.catalog.split_store import IndexedList, Rows, shard_files, shipped_ids, split
from edgereco.catalog.sqlite_bundle import (
    CATALOGUE_SQLITE_NAME,
    build_catalogue_sqlite,
    can_stage_catalogue_sqlite,
)
from edgereco.catalog.staged_list import read_indexed_list
from edgereco.reco.cooccurrence import CooccurrenceMatrix, renamed
from edgereco.reco.ranking_config import DEFAULT_RANKING_CONFIG, RankingConfig
from edgereco.reco.score_receipt import (
    RANKING_RECEIPT_NAME,
    sign_ranking_receipt,
    signing_key_from_seed,
)
from edgereco.safe_io import read_regular_bytes

# Logical top-level entries a bundle staging dir must provide; ``vector`` is a dir.
BUNDLE_FILES: Final[tuple[str, ...]] = (
    "products.jsonl",
    "vector",
    "catalog_meta.json",
    "ranking_config.json",
    "ranking_receipt.json",
    "cooccurrence.json",
    "images",
)
#: Raster extensions a staged REAL photo may carry (mirrors ``image_download``).
#: ``svg`` is deliberately absent — that is the generated placeholder, not a photo.
_PHOTO_EXTENSIONS: Final[frozenset[str]] = frozenset({"jpg", "png", "webp"})
_META_NAME: Final[str] = "catalog_meta.json"
_RANKING_NAME: Final[str] = "ranking_config.json"
_COOCCURRENCE_NAME: Final[str] = "cooccurrence.json"
#: The small files that every store carries, whatever form its products have.
_SETTINGS: Final[tuple[str, ...]] = (
    _META_NAME,
    _RANKING_NAME,
    RANKING_RECEIPT_NAME,
    _COOCCURRENCE_NAME,
)

#: Meta schema bumped to 2 once the bundle began carrying ``ranking_config.json`` +
#: ``cooccurrence.json``. A pre-feature ``catalog_meta.json`` has no ``schema_version``
#: field and so reads back as ``1`` (legacy); a current bundle stamps this value. The
#: gap lets a consumer tell "older bundle predates this file" (default is correct) from
#: "current bundle is unexpectedly missing a file it should have" (corruption — raise).
CURRENT_META_SCHEMA: Final[int] = 2
MAX_SEQUENCE: Final[int] = 2**53 - 1


class SequenceNotIncreasingError(ValueError):
    """A publish would not raise the origin's signed ``sequence`` (fail closed).

    Every consumer keeps the highest pointer it accepted as an anti-rollback floor:
    ``@gainratio/browser`` refuses a lower or equal ``sequence`` over a different
    manifest, and edge-proc >=0.3.0 promotes a same-version release only on a strictly
    greater one. A publish at or below what the origin already serves would strand
    every returning shopper, so the producer refuses it before signing anything.
    """


#: A served ``latest`` pointer is a few hundred bytes; anything past this is refused.
_MAX_POINTER_BYTES: Final[int] = 64 * 1024
_PUBLISH_LOCK_NAME: Final[str] = ".publish.lock"
#: How long a publisher waits for another one on the same origin before giving up.
_PUBLISH_LOCK_TIMEOUT_S: Final[float] = 300.0
_CHANNEL: Final[str] = "stable"


def _unreadable(latest: Path, why: str) -> SequenceNotIncreasingError:
    return SequenceNotIncreasingError(
        f"cannot read the served sequence from {latest} ({why}); refusing to publish "
        "over a pointer whose rollback floor is unknown"
    )


def _check_range(sequence: int) -> int:
    if not 1 <= sequence <= MAX_SEQUENCE:
        raise ValueError(f"sequence must be between 1 and {MAX_SEQUENCE}, got {sequence}")
    return sequence


def _strict_sequence(raw: object) -> int | None:
    """The pointer's ``sequence`` if it is a plain JSON integer in the safe range.

    ``None`` only when the key is ABSENT (a pre-counter pointer). ``null``, a bool, a
    float, a string, a negative, or anything past 2**53-1 raises ``ValueError``.
    """
    if not isinstance(raw, dict):
        raise ValueError("latest is not a JSON object")
    if "sequence" not in raw:
        return None
    value = raw["sequence"]
    if type(value) is not int or not 0 <= value <= MAX_SEQUENCE:
        raise ValueError("sequence is not a JSON integer in [0, 2**53-1]")
    return value


def _verify_served(pointer: VersionPointer, public_key: bytes, catalog_id: str) -> None:
    """Trust a served pointer only if THIS publisher signed it for THIS catalog."""
    if pointer.bundle_id != catalog_id or pointer.channel != _CHANNEL:
        raise ValueError("latest names another catalog or channel")
    Ed25519Verifier.from_public_bytes(public_key).verify(
        pointer_signing_bytes(pointer), pointer.signature
    )


def served_sequence(origin_dir: Path, *, public_key: bytes, catalog_id: str) -> int | None:
    """The ``sequence`` of the pointer ``origin_dir`` serves now, or ``None`` if none.

    ``None`` means there is no ``latest`` at all (a fresh origin) or it predates the
    counter. Otherwise ``latest`` must be a regular, non-symlinked, bounded file whose
    ``sequence`` is a plain safe integer, and it must carry a valid signature by
    ``public_key`` for ``catalog_id``. Anything else is refused rather than trusted as a
    floor: a forged huge sequence would push every later release out of range, and a
    guessed floor could sign a release every client rejects.
    """
    latest = origin_dir / "latest"
    if not latest.exists() and not latest.is_symlink():
        return None
    try:
        data = read_regular_bytes(latest, label="served latest", max_bytes=_MAX_POINTER_BYTES)
        sequence = _strict_sequence(json.loads(data))
        _verify_served(VersionPointer.model_validate_json(data), public_key, catalog_id)
    except (OSError, ValueError, SignatureError) as exc:
        raise _unreadable(latest, str(exc)) from exc
    return sequence


def next_sequence(
    origin_dir: Path, *, public_key: bytes, catalog_id: str, at_least: int | None = None
) -> int:
    """One more than the highest of ``origin_dir``'s served sequence and ``at_least``."""
    served = served_sequence(origin_dir, public_key=public_key, catalog_id=catalog_id)
    floors = [value for value in (served, at_least) if value is not None]
    return _check_range(max(floors, default=0) + 1)


def _require_increasing(
    origin_dir: Path, sequence: int | None, *, public_key: bytes, catalog_id: str
) -> int:
    """Resolve ``sequence`` (``None`` = next) and refuse one that does not climb."""
    served = served_sequence(origin_dir, public_key=public_key, catalog_id=catalog_id)
    if sequence is None:
        return _check_range((served or 0) + 1)
    _refuse_stale(origin_dir, _check_range(sequence), served)
    return sequence


def _refuse_stale(origin_dir: Path, sequence: int, served: int | None) -> None:
    if served is not None and sequence <= served:
        raise SequenceNotIncreasingError(
            f"sequence {sequence} must be strictly greater than {served}, the sequence "
            f"{origin_dir / 'latest'} serves now; returning shoppers refuse anything "
            "lower or equal as a rollback (see docs/DEPLOY.md)"
        )


@contextmanager
def _publish_lock(origin_dir: Path) -> Iterator[None]:
    """Serialize publishers on one origin from the ``latest`` read to its write.

    Separate from edge-proc's own store lock on purpose: that one covers only the
    bundle write, and nesting inside its private path would couple us to it.

    The lock file stays after release (filelock >= 3.29.5). Never unlink it here:
    a waiter could then hold the old inode while a newcomer locks a new one.
    """
    lock_path = origin_dir / _PUBLISH_LOCK_NAME
    if lock_path.is_symlink():
        raise SequenceNotIncreasingError(f"refusing a symlinked publish lock: {lock_path}")
    try:
        with FileLock(lock_path, timeout=_PUBLISH_LOCK_TIMEOUT_S):
            yield
    except Timeout as exc:
        raise SequenceNotIncreasingError(
            f"another publisher holds {lock_path}; retry when it finishes"
        ) from exc


class CatalogMeta(BaseModel):
    """Domain metadata bundled as ``catalog_meta.json`` (typed JSON).

    ``schema_version`` defaults to ``1`` so a pre-feature bundle (no such field) parses
    unchanged — the committed bundle stays byte-stable. A fresh publish stamps
    ``CURRENT_META_SCHEMA``.
    """

    catalog_id: str
    version: str
    embedding_model: str
    embedding_dim: int
    embedding_count: int
    product_count: int
    schema_version: int = 1
    ivf_shards: int | None = None


class Release(NamedTuple):
    """Where a store is published, under which name and number, and the key that signs it.

    ``sequence`` defaults to one more than ``origin_dir`` serves now (``1`` on a fresh
    origin). An explicit value must be in ``[1, 2**53-1]`` and strictly greater than
    the served one, or the publish is refused before the origin is written. The served
    ``latest`` is trusted only if this key signed it for ``catalog_id``.
    """

    origin_dir: Path
    private_key_path: Path
    catalog_id: str
    version: str
    embedding_model: str
    sequence: int | None = None


def publish_for_browsers(staging_dir: Path, release: Release) -> CatalogMeta:
    """Publish the indexed list in ``staging_dir`` as files that a browser opens one at a time.

    However long the list is, a visitor downloads its first file, and three more at most for a
    search (``split_store``). A store that a browser wouldn't open is refused.
    """
    pictures = _localize_product_images(staging_dir, ImageMode.LOCAL)
    listed = read_indexed_list(staging_dir)
    parts = split(listed)
    meta = _count(listed, release, ivf_shards=len(parts))
    files = pictures | _settings(staging_dir, release, meta)
    files |= _split_files(staging_dir, listed, parts)
    refuse_too_large(files)
    _sign_origin(files, release, _select_chunker(sqlite_only=True, ivf_shards=len(parts)))
    return meta


def publish_for_server(staging_dir: Path, release: Release) -> CatalogMeta:
    """Publish the indexed list in ``staging_dir`` whole, as the optional Python server loads it."""
    pictures = _localize_product_images(staging_dir, ImageMode.LOCAL)
    meta = _count(read_indexed_list(staging_dir), release)
    files = pictures | _settings(staging_dir, release, meta)
    files["products.jsonl"] = _read_staged(staging_dir, "products.jsonl")
    _read_tree(staging_dir, "vector", files)
    _sign_origin(files, release, GearCDC())
    return meta


def _count(listed: IndexedList, release: Release, ivf_shards: int | None = None) -> CatalogMeta:
    products, dimension = listed.vectors.shape
    return CatalogMeta(
        catalog_id=release.catalog_id,
        version=release.version,
        embedding_model=release.embedding_model,
        embedding_dim=dimension,
        embedding_count=products,
        product_count=products,
        schema_version=CURRENT_META_SCHEMA,
        ivf_shards=ivf_shards,
    )


def _settings(staging_dir: Path, release: Release, meta: CatalogMeta) -> dict[str, bytes]:
    """What both kinds of store carry besides the products and their pictures."""
    _write_json_no_follow(staging_dir / _META_NAME, meta.model_dump_json(exclude_none=True))
    _ensure_ranking_config(staging_dir)
    _ensure_cooccurrence(staging_dir)
    _write_ranking_receipt(staging_dir, release.private_key_path)
    return {name: _read_staged(staging_dir, name) for name in _SETTINGS}


def _split_files(staging_dir: Path, listed: IndexedList, parts: list[Rows]) -> dict[str, bytes]:
    """The products in one file per part, and what names them by the ids they have there."""
    bought = CooccurrenceMatrix.model_validate_json(_read_staged(staging_dir, _COOCCURRENCE_NAME))
    shipped = renamed(bought, shipped_ids(listed.products, parts))
    files = shard_files(listed, parts) | {_COOCCURRENCE_NAME: shipped.model_dump_json().encode()}
    return _with_shard_words(files, len(parts))


def _sign_origin(files: dict[str, bytes], release: Release, chunker: GearCDC) -> None:
    """Sign ``files`` as the next version of the store that ``origin_dir`` serves.

    One lock on ``origin_dir`` spans the read of the served ``latest`` through the write of
    the new one, so concurrent publishers can neither sign the same sequence nor land an
    older one last.
    """
    private_bytes = release.private_key_path.read_bytes()
    public_key = Ed25519PrivateKey.from_private_bytes(private_bytes).public_key()
    release.origin_dir.mkdir(parents=True, exist_ok=True)
    with _publish_lock(release.origin_dir):
        sequence = _require_increasing(
            release.origin_dir,
            release.sequence,
            public_key=public_key.public_bytes_raw(),
            catalog_id=release.catalog_id,
        )
        build_bundle(
            files=files,
            store=FilesystemCacheStore(release.origin_dir),
            chunker=chunker,
            signer=Ed25519Signer.from_private_bytes(private_bytes),
            bundle_id=release.catalog_id,
            version=release.version,
            bind_identity=True,
            channel=_CHANNEL,
            sequence=sequence,
        )


def _select_chunker(*, sqlite_only: bool, ivf_shards: int | None) -> GearCDC:
    if ivf_shards is not None:
        return LimitedChunker(min_size=131072, avg_size=262144, max_size=1048576)
    if sqlite_only:
        return LimitedChunker(min_size=32768, avg_size=65536, max_size=262144)
    return LimitedChunker()


def publish_bundle(
    *,
    staging_dir: Path,
    origin_dir: Path,
    private_key_path: Path,
    catalog_id: str,
    version: str,
    embedding_model: str,
    embedding_dim: int,
    embedding_count: int,
    product_count: int,
    require_feature_files: bool = False,
    sequence: int | None = None,
    image_mode: ImageMode = ImageMode.LOCAL,
    sqlite_only: bool = False,
    ivf_shards: int | None = None,
) -> None:
    """Write ``catalog_meta.json`` then build the signed origin from the staging dir.

    ``sequence`` works as described at :class:`Release`.

    ``require_feature_files`` republishes a CURRENT bundle: ``ranking_config.json`` and
    ``cooccurrence.json`` MUST already be staged (a retrain re-staging a synced bundle),
    so a missing file raises instead of silently baking in legacy defaults. A fresh
    build leaves it ``False`` and the producer writes the defaults for the first time.
    """
    if sequence is not None:
        _check_range(sequence)
    meta = CatalogMeta(
        catalog_id=catalog_id,
        version=version,
        embedding_model=embedding_model,
        embedding_dim=embedding_dim,
        embedding_count=embedding_count,
        product_count=product_count,
        schema_version=CURRENT_META_SCHEMA,
        ivf_shards=ivf_shards,
    )
    files = _stage_files(
        staging_dir,
        meta,
        private_key_path,
        image_mode,
        require_feature_files,
        sqlite_only=sqlite_only,
    )
    release = Release(origin_dir, private_key_path, catalog_id, version, embedding_model, sequence)
    _sign_origin(files, release, _select_chunker(sqlite_only=sqlite_only, ivf_shards=ivf_shards))


def _stage_files(
    staging_dir: Path,
    meta: CatalogMeta,
    private_key_path: Path,
    image_mode: ImageMode,
    require_feature_files: bool,
    *,
    sqlite_only: bool = False,
) -> dict[str, bytes]:
    """Write the derived staging files, then read the complete signed file set."""
    _write_json_no_follow(staging_dir / _META_NAME, meta.model_dump_json(exclude_none=True))
    if (
        not sqlite_only
        or (staging_dir / "products.jsonl").exists()
        or (staging_dir / "products.jsonl").is_symlink()
    ):
        _localize_product_images(staging_dir, image_mode)
    else:
        _refuse_symlink(staging_dir / "images", staging_dir)
    _ensure_ranking_config(staging_dir, require_present=require_feature_files)
    _ensure_cooccurrence(staging_dir, require_present=require_feature_files)
    _write_ranking_receipt(staging_dir, private_key_path)
    _maybe_stage_catalogue_sqlite(staging_dir, meta, quantize_int8=sqlite_only)
    files = _read_bundle_files(staging_dir, sqlite_only=sqlite_only)
    return _with_shard_words(files, meta.ivf_shards)


def _with_shard_words(files: dict[str, bytes], ivf_shards: int | None) -> dict[str, bytes]:
    """Add the word table, built from the very shards being signed so it can never go stale."""
    if ivf_shards is None:
        return files
    shards = (files[shard_relpath(shard)] for shard in range(ivf_shards))
    return {**files, SHARD_WORDS_NAME: build_shard_words(shards)}


def _maybe_stage_catalogue_sqlite(
    staging_dir: Path, meta: CatalogMeta, *, quantize_int8: bool = False
) -> None:
    """Build canonical ``catalogue.sqlite`` when the staged vector artifacts are complete."""
    sqlite_path = staging_dir / CATALOGUE_SQLITE_NAME
    _refuse_symlink(sqlite_path, staging_dir)
    if can_stage_catalogue_sqlite(
        staging_dir,
        embedding_dim=meta.embedding_dim,
        embedding_count=meta.embedding_count,
    ):
        payload = build_catalogue_sqlite(
            staging_dir,
            embedding_dim=meta.embedding_dim,
            embedding_count=meta.embedding_count,
            quantize_int8=quantize_int8,
        )
        _write_bytes_no_follow(sqlite_path, payload)


def _ensure_ranking_config(staging_dir: Path, *, require_present: bool = False) -> None:
    """Materialize one canonical typed ``ranking_config.json``.

    Existing config is validated then rewritten from Pydantic so the signed bytes,
    proof hash, and browser all consume the same default-expanded, extra-free shape.
    A fresh build gets ``DEFAULT_RANKING_CONFIG``. A missing required file fails.
    """
    ranking_path = staging_dir / _RANKING_NAME
    if ranking_path.exists():
        config = RankingConfig.model_validate_json(ranking_path.read_bytes())
        _write_json_no_follow(ranking_path, config.model_dump_json())
        return
    if require_present:
        raise FileNotFoundError(
            f"{ranking_path} missing from a current-schema bundle; refusing to "
            "silently republish with legacy default weights"
        )
    _write_json_no_follow(ranking_path, DEFAULT_RANKING_CONFIG.model_dump_json())


def _write_ranking_receipt(staging_dir: Path, private_key_path: Path) -> None:
    """Seal the static STAGED ranking proof — regenerated every publish.

    A derived artifact like ``catalog_meta.json``: always rewritten from the staged
    ``ranking_config.json`` plus the publisher key (the same raw Ed25519 seed that
    signs the bundle), never carried over from a synced bundle. The payload binds the
    complete config and deterministic formula probes, never a shopper-specific score.
    """
    config = RankingConfig.model_validate_json((staging_dir / _RANKING_NAME).read_bytes())
    receipt = sign_ranking_receipt(config, signing_key_from_seed(private_key_path))
    _write_json_no_follow(staging_dir / RANKING_RECEIPT_NAME, receipt.model_dump_json())


def _ensure_cooccurrence(staging_dir: Path, *, require_present: bool = False) -> None:
    """Materialize ``cooccurrence.json`` if absent; default is an empty matrix.

    A staging dir carried over from a synced bundle keeps its matrix verbatim; a
    fresh build (or a catalog with no interaction data) gets an empty
    ``CooccurrenceMatrix``. When ``require_present`` (republishing a CURRENT bundle),
    a missing file raises instead of silently degrading to an empty matrix.
    """
    cooc_path = staging_dir / _COOCCURRENCE_NAME
    if cooc_path.exists():
        CooccurrenceMatrix.model_validate_json(cooc_path.read_bytes())
        return
    if require_present:
        raise FileNotFoundError(
            f"{cooc_path} missing from a current-schema bundle; refusing to "
            "silently republish with an empty co-occurrence matrix"
        )
    _write_json_no_follow(cooc_path, CooccurrenceMatrix().model_dump_json())


def _localize_product_images(staging_dir: Path, image_mode: ImageMode) -> dict[str, bytes]:
    """Point every product's ``image_url`` at a local card, and return the cards in use.

    In ``ImageMode.REMOTE`` this is a no-op: the catalog keeps its own CDN urls and the
    deployment is responsible for listing those hosts in ``img-src``.

    The storefront renders an ``<img>`` only for a root-relative, same-origin url
    (``ProductImage.isLocalImage``) and production ships ``img-src 'self' data:``, so
    a bundle carrying third-party CDN urls shows NO product image — and would leak
    every visitor's IP to that CDN if it did. Localizing here, in the producer, means
    every publisher gets a catalog whose urls are servable and cards that are inside
    the signature, not just the demo rebuild script.

    SCOPE: this guarantees the cards EXIST and are signed. Serving them is still the
    deployer's step — the SPA fetches ``/images/<id>.svg`` from the static origin, and
    only ``scripts/rebuild_example_bundle.py`` currently mirrors them there (into
    ``frontend/app/public/images``). A third-party publisher must copy the bundle's
    ``images/`` to its own static root.

    Idempotent: the url is derived from the product id, and the renderer is
    deterministic, so republishing an already-localized catalog is a no-op bytewise.

    Note the ``images`` DIR is symlink-checked as well as each card. ``O_NOFOLLOW``
    only guards the FINAL path component, and ``mkdir(exist_ok=True)`` accepts a
    symlink that already points at a directory — so without this check a planted
    ``images -> /somewhere`` would redirect every card write out of the staging tree.
    """
    products_path = staging_dir / "products.jsonl"
    _refuse_symlink(products_path, staging_dir)
    images_dir = staging_dir / "images"
    _refuse_symlink(images_dir, staging_dir)
    if image_mode is ImageMode.REMOTE:
        return {}  # nothing to write: the catalog's own urls ARE the contract here
    rewritten, cards = localize_catalog(
        products_path.read_text(encoding="utf-8"), _staged_photos(images_dir), image_mode
    )
    _write_json_no_follow(products_path, rewritten)
    if image_mode is ImageMode.LOCAL_NO_IMAGES:
        return cards
    images_dir.mkdir(exist_ok=True)
    for relpath, svg in cards.items():
        _write_bytes_no_follow(staging_dir / relpath, svg)
    return cards


def _staged_photos(images_dir: Path) -> dict[str, str]:
    """Map product id -> extension for every REAL photo the build already localized.

    A staged ``<id>.jpg`` means the download step succeeded for that product, so the
    producer points its url there and leaves the bytes alone. ``.svg`` is skipped: it
    is the placeholder this function's caller regenerates, never a real photo.
    """
    if not images_dir.is_dir():
        return {}
    return {
        path.stem: path.suffix.lstrip(".").lower()
        for path in sorted(images_dir.iterdir())
        if _is_staged_photo(path)
    }


def _is_staged_photo(path: Path) -> bool:
    """A real, non-symlinked photo file the download step left for the producer."""
    return (
        path.is_file()
        and not path.is_symlink()
        and path.suffix.lstrip(".").lower() in _PHOTO_EXTENSIONS
    )


def _open_no_follow(path: Path) -> int:
    """Open ``path`` for writing, refusing to follow a symlink at the final component.

    The producer unconditionally (re)writes its staging files — ``catalog_meta.json``
    every publish, plus ``ranking_config.json`` / ``cooccurrence.json`` when defaulting
    and the localized ``products.jsonl`` / ``images/*.svg``. Plain ``Path.write_text``
    FOLLOWS a pre-planted symlink at that path and would clobber whatever it targets: an
    arbitrary host-file WRITE-through (the mirror of the read-side guard below).
    ``O_NOFOLLOW`` makes ``os.open`` fail with ``ELOOP`` on a symlink, so the write can
    never be redirected; fail closed with a clear ``ValueError``. A real file at the same
    path is created/truncated exactly as ``write_text`` would — only a symlink is
    refused. Portable: a platform without the flag yields ``0`` (a no-op bit).
    """
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    try:
        return os.open(path, flags, 0o644)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError(
                f"refusing to write staging file {path.name!r} through a symlink: a "
                "planted symlink would redirect the producer's write to an arbitrary file"
            ) from exc
        raise


def _write_json_no_follow(path: Path, payload: str) -> None:
    """Write text to ``path`` through the symlink-refusing open."""
    with os.fdopen(_open_no_follow(path), "w", encoding="utf-8") as handle:
        handle.write(payload)


def _write_bytes_no_follow(path: Path, payload: bytes) -> None:
    """Write bytes to ``path`` through the symlink-refusing open."""
    with os.fdopen(_open_no_follow(path), "wb") as handle:
        handle.write(payload)


def _refuse_symlink(path: Path, staging_dir: Path) -> None:
    """Fail closed if ``path`` is a symlink, BEFORE anything follows it.

    A symlinked staging entry — a fixed-name top-level file or one nested under
    ``vector/`` — would let ``read_bytes()``/``is_file()`` follow the link and inline
    an arbitrary host file into the SIGNED, world-readable bundle (arbitrary-file
    read). Refuse it rather than sign whatever the link points at.
    """
    if path.is_symlink():
        rel = path.relative_to(staging_dir).as_posix()
        raise ValueError(
            f"refusing to bundle symlinked staging entry {rel!r}: a symlink "
            "would inline an arbitrary file into the signed bundle"
        )


def _read_staged(staging_dir: Path, name: str) -> bytes:
    path = staging_dir / name
    _refuse_symlink(path, staging_dir)
    return path.read_bytes()


def _read_optional_shards(staging_dir: Path, files: dict[str, bytes]) -> None:
    centroids_path = staging_dir / IVF_CENTROIDS_NAME
    _refuse_symlink(centroids_path, staging_dir)
    if centroids_path.is_file():
        files[IVF_CENTROIDS_NAME] = centroids_path.read_bytes()
    shards_dir = staging_dir / SHARDS_SUBDIR
    _refuse_symlink(shards_dir, staging_dir)
    if shards_dir.is_dir():
        _read_tree(staging_dir, SHARDS_SUBDIR, files)


def _read_bundle_files(staging_dir: Path, *, sqlite_only: bool = False) -> dict[str, bytes]:
    """Read every bundle file into ``{relpath: bytes}`` (``vector/`` + ``images/`` recursed).

    Every entry — the fixed top-level files AND each file under ``vector/`` /
    ``images/`` — is checked with ``is_symlink()`` before it is read, so a planted
    symlink can never inline an arbitrary host file into the signed bundle. The
    ``images/`` dir is optional: a staging dir without one (an older catalog, or a
    republish that predates baked-in cards) simply signs no image entries.
    """
    top_names = _SETTINGS if sqlite_only else ("products.jsonl", *_SETTINGS)
    files = {name: _read_staged(staging_dir, name) for name in top_names}
    sqlite_path = staging_dir / CATALOGUE_SQLITE_NAME
    _refuse_symlink(sqlite_path, staging_dir)
    if sqlite_path.is_file():
        files[CATALOGUE_SQLITE_NAME] = sqlite_path.read_bytes()
    _read_optional_shards(staging_dir, files)
    if not sqlite_only:
        _read_tree(staging_dir, "vector", files)
    _read_tree(staging_dir, "images", files, skip_extensions=_PHOTO_EXTENSIONS)
    return files


def _read_tree(
    staging_dir: Path,
    subdir: str,
    files: dict[str, bytes],
    *,
    skip_extensions: frozenset[str] = frozenset(),
) -> None:
    """Read every file under ``staging_dir/subdir`` into ``files`` (symlink-refused).

    ``skip_extensions`` keeps DOWNLOADED PRODUCT PHOTOS out of the signed set. They are
    an ORIGIN asset, not bundle payload: `syncIndex` reassembles and hash-verifies every
    file in the manifest on every sync, so signing ~16 MB of photos would make each
    visitor download and verify bytes no client ever reads back — the SPA loads
    ``/images/<id>`` as ordinary static assets, lazily, from the same origin. Excluding
    them keeps the bundle ~4.6 MB and the "one small signed file" promise intact.
    """
    for path in sorted((staging_dir / subdir).rglob("*")):
        _refuse_symlink(path, staging_dir)
        if path.is_file() and path.suffix.lstrip(".").lower() not in skip_extensions:
            files[path.relative_to(staging_dir).as_posix()] = path.read_bytes()
