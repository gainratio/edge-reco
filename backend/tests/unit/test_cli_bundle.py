"""``edgereco bundle`` makes a store that a browser opens, from any indexed product list.

A shop runs the command as the guides show it. Everything that would only go wrong later,
in the shopper's browser, has to stop here with a sentence the shop can act on.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
from collections.abc import Callable, Sequence
from contextlib import closing
from pathlib import Path
from typing import Final, NamedTuple

import pytest
from click.testing import Result
from edgeproc.bundles.signing import Ed25519Verifier, generate_keypair
from tests.published import published
from tests.signing import save_seed
from tests.staged import write_index
from typer.testing import CliRunner

from edgereco.api.deps import ServiceContainer
from edgereco.catalog import browser_limits
from edgereco.catalog.models import Product
from edgereco.cli import app
from edgereco.embeddings.encoder import ProductEncoder
from edgereco.reco.cooccurrence import CooccurrenceMatrix, Neighbor

#: One more than a single file holds.
_LONG: Final = 16_701
_DIM: Final = 8


class Shipped(NamedTuple):
    """What the store says about a product."""

    id: str
    picture: str


def _write_products(staging: Path, ids: Sequence[str]) -> None:
    lines = [Product(id=i, title=i, category="Socks").model_dump_json() + "\n" for i in ids]
    (staging / "products.jsonl").write_text("".join(lines), encoding="utf-8")


def _indexed(staging: Path, ids: Sequence[str]) -> Path:
    """What ``edgereco build-catalog`` and ``edgereco index`` leave for these products."""
    staging.mkdir()
    _write_products(staging, ids)
    write_index(staging, ids, dim=_DIM)
    return staging


@pytest.fixture
def staging(tmp_path: Path) -> Path:
    return _indexed(tmp_path / "staging", ["SOCK-1", "BAG-1"])


def _bundle(staging: Path, *options: str) -> Result:
    key = staging.parent / "private.key"
    if not key.exists():
        private, public = generate_keypair()
        save_seed(private.private_bytes_raw(), key)
        (staging.parent / "public.key").write_bytes(public.public_bytes_raw())
    return CliRunner().invoke(
        app, ["bundle", str(staging), str(staging.parent / "origin"), str(key), *options]
    )


def _published(staging: Path, *options: str) -> dict[str, bytes]:
    result = _bundle(staging, *options)
    assert result.exit_code == 0, result.output
    return published(staging.parent / "origin")


def _shipped(files: dict[str, bytes]) -> list[Shipped]:
    """Every product in the store, file by file."""
    return [
        product
        for name, shard in sorted(files.items())
        if name.startswith("shards/")
        for product in _shipped_in(shard)
    ]


def _shipped_in(shard: bytes) -> list[Shipped]:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.deserialize(shard)
        rows = conn.execute("SELECT id, image_url FROM products ORDER BY rowid")
        return [Shipped(*row) for row in rows]


def test_it_makes_the_files_a_browser_asks_for_and_counts_the_products(staging: Path) -> None:
    files = _published(staging)
    products = _shipped(files)

    assert [product.id for product in products] == ["SOCK-1", "BAG-1"]
    assert files.keys() == {
        *(product.picture.removeprefix("/") for product in products),
        "catalog_meta.json",
        "cooccurrence.json",
        "ivf_centroids.f32",
        "ranking_config.json",
        "ranking_receipt.json",
        "shard_words.bin",
        "shards/shard_00.sqlite",
    }
    meta = json.loads(files["catalog_meta.json"])
    assert meta["product_count"] == meta["embedding_count"] == 2
    assert (meta["embedding_dim"], meta["ivf_shards"]) == (_DIM, 1)


def test_it_leaves_out_the_pictures_of_products_that_are_gone(staging: Path) -> None:
    """The guide uses one folder for every new list, and a browser takes 1,024 files. Pictures
    of older lists once piled up until no browser opened the store."""
    _published(staging)
    _write_products(staging, ["HAT-1"])
    write_index(staging, ["HAT-1"], dim=_DIM)
    files = _published(staging)
    (hat,) = _shipped(files)
    assert [name for name in files if name.startswith("images/")] == [hat.picture[1:]]


@pytest.fixture(scope="module")
def long_store(tmp_path_factory: pytest.TempPathFactory) -> dict[str, bytes]:
    """A store of two files. Shoppers of P0 often buy P16700, which ends up in the other one."""
    ids = [f"P{number}" for number in range(_LONG)]
    staging = _indexed(tmp_path_factory.mktemp("long") / "staging", ids)
    bought = CooccurrenceMatrix(
        neighbors={"P0": [Neighbor(id="P16700", score=0.5), Neighbor(id="GONE", score=0.4)]}
    )
    (staging / "cooccurrence.json").write_text(bought.model_dump_json(), encoding="utf-8")
    return _published(staging)


def test_a_list_too_long_for_one_file_becomes_several(long_store: dict[str, bytes]) -> None:
    assert json.loads(long_store["catalog_meta.json"])["ivf_shards"] == 2
    shipped = [product.id for product in _shipped(long_store)]
    assert len(shipped) == _LONG
    assert {id_.removeprefix("S01-") for id_ in shipped} == {f"P{n}" for n in range(_LONG)}


def test_products_bought_together_go_by_the_ids_they_have_in_the_store(
    long_store: dict[str, bytes],
) -> None:
    bought = CooccurrenceMatrix.model_validate_json(long_store["cooccurrence.json"])
    assert bought.neighbors == {"P0": [Neighbor(id="S01-P16700", score=0.5)]}


def test_it_says_how_many_products_and_files_the_store_has(staging: Path) -> None:
    assert "(2 products in 1 file)" in _bundle(staging).output


def test_bundling_the_same_list_again_changes_nothing(staging: Path) -> None:
    assert _published(staging) == _published(staging)


def _assert_refused(staging: Path, result: Result, *said: str) -> None:
    assert result.exit_code == 1, result.output
    assert isinstance(result.exception, SystemExit), "a traceback is not an answer"
    for words in said:
        assert words in result.output
    assert not (staging.parent / "origin").exists()


def test_it_refuses_an_index_made_from_another_list(staging: Path) -> None:
    _write_products(staging, ["SOCK-1", "LAMP-1"])
    _assert_refused(staging, _bundle(staging), "edgereco index")


def test_it_refuses_a_list_without_an_index(staging: Path) -> None:
    (staging / "vector" / "state.json").unlink()
    _assert_refused(staging, _bundle(staging), "edgereco index")


def test_it_refuses_an_empty_list(tmp_path: Path) -> None:
    empty = tmp_path / "staging"
    empty.mkdir()
    _write_products(empty, [])
    _assert_refused(empty, _bundle(empty), "no products")


@pytest.mark.parametrize(
    ("limit", "measure", "way_out"),
    [
        ("MAX_FILES", len, "pictures"),
        ("MAX_FILE_BYTES", max, browser_limits.WHAT_FITS),
        ("MAX_STORE_BYTES", sum, browser_limits.WHAT_FITS),
    ],
)
def test_it_refuses_a_store_too_big_for_a_browser(
    staging: Path,
    monkeypatch: pytest.MonkeyPatch,
    limit: str,
    measure: Callable[[list[int]], int],
    way_out: str,
) -> None:
    size = measure([len(data) for data in _published(staging).values()])
    shutil.rmtree(staging.parent / "origin")

    monkeypatch.setattr(browser_limits, limit, size - 1)
    _assert_refused(staging, _bundle(staging), "too big", f"{size - 1:,}", way_out)

    monkeypatch.setattr(browser_limits, limit, size)
    assert _bundle(staging).exit_code == 0


def test_it_refuses_a_store_of_more_pieces_than_a_browser_takes(
    staging: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pieces = len({hashlib.sha256(data).digest() for data in _published(staging).values()})

    monkeypatch.setattr(browser_limits, "MAX_DIFFERENT_PIECES", pieces)
    assert _bundle(staging).exit_code == 0

    monkeypatch.setattr(browser_limits, "MAX_DIFFERENT_PIECES", pieces - 1)
    refused = _bundle(staging)
    assert refused.exit_code == 1
    assert "too big" in refused.output


def test_readme_guide_and_help_say_how_many_products_fit_in_the_words_of_the_refusal() -> None:
    fits = "about 700,000 products with short descriptions, or a million without"
    assert fits == browser_limits.WHAT_FITS
    repo = Path(__file__).resolve().parents[3]
    pages = [(repo / name).read_text("utf-8") for name in ("README.md", "docs/QUICKSTART.md")]
    help_ = CliRunner().invoke(app, ["bundle", "--help"]).output
    for text in (*pages, help_):
        assert fits in " ".join(text.split())


class _StubEncoder(ProductEncoder):
    """Turns a search into a vector without the language model."""

    def __init__(self, model_name: str) -> None:
        self.model_name = model_name

    @property
    def dim(self) -> int:
        return _DIM


def test_the_server_option_makes_a_list_that_the_python_server_opens(staging: Path) -> None:
    _published(staging, "--server")

    public_key = (staging.parent / "public.key").read_bytes()
    server = ServiceContainer.from_synced(
        base_url=str(staging.parent / "origin"),
        cache_root=staging.parent / "cache",
        verifier=Ed25519Verifier.from_public_bytes(public_key),
        encoder_factory=_StubEncoder,
    )
    assert [product.id for product in server.catalog] == ["SOCK-1", "BAG-1"]
    assert server.vector.ntotal == 2
