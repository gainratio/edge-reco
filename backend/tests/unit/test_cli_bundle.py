"""``edgereco bundle`` counts the products itself and refuses what a store can't open.

A shop runs the command as the guides show it. Everything that would only go wrong later,
in the shopper's browser, has to stop here with a sentence the shop can act on.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path

import pytest
from click.testing import Result
from edgeproc.bundles.manifest import IndexManifest, VersionPointer
from edgeproc.bundles.signing import generate_keypair
from tests.signing import save_seed
from tests.staged import write_index
from typer.testing import CliRunner

from edgereco.catalog import piece_limit
from edgereco.catalog.models import Product
from edgereco.cli import app


def _write_products(staging: Path, ids: Sequence[str]) -> None:
    lines = [Product(id=i, title=i, category="Socks").model_dump_json() + "\n" for i in ids]
    (staging / "products.jsonl").write_text("".join(lines), encoding="utf-8")


@pytest.fixture
def staging(tmp_path: Path) -> Path:
    """Two products and the index that ``edgereco index`` would make from them."""
    folder = tmp_path / "staging"
    folder.mkdir()
    _write_products(folder, ["SOCK-1", "BAG-1"])
    write_index(folder, ["SOCK-1", "BAG-1"])
    return folder


def _bundle(staging: Path, *options: str) -> Result:
    key = staging.parent / "private.key"
    if not key.exists():
        save_seed(generate_keypair()[0].private_bytes_raw(), key)
    return CliRunner().invoke(
        app, ["bundle", str(staging), str(staging.parent / "origin"), str(key), *options]
    )


def _signed_list(staging: Path) -> IndexManifest:
    origin = staging.parent / "origin"
    pointer = VersionPointer.model_validate_json((origin / "latest").read_bytes())
    return IndexManifest.model_validate_json(
        (origin / "manifest" / pointer.manifest_hash).read_bytes()
    )


def _assert_refused(staging: Path, result: Result, *said: str) -> None:
    assert result.exit_code == 1, result.output
    assert isinstance(result.exception, SystemExit), "a traceback is not an answer"
    for words in said:
        assert words in result.output
    assert not (staging.parent / "origin" / "latest").exists()


def test_it_counts_the_products_and_makes_a_list_the_store_can_open(staging: Path) -> None:
    result = _bundle(staging)

    assert result.exit_code == 0, result.output
    meta = json.loads((staging / "catalog_meta.json").read_text(encoding="utf-8"))
    assert (meta["product_count"], meta["embedding_count"]) == (2, 2)
    # The store opens this file. It was missing while the count stayed 0.
    assert "catalogue.sqlite" in {entry.path for entry in _signed_list(staging).files}


@pytest.mark.parametrize("option", ["--product-count", "--embedding-count"])
def test_it_refuses_a_number_that_is_wrong(staging: Path, option: str) -> None:
    _assert_refused(staging, _bundle(staging, option, "3"), "has 2 products, not 3")


@pytest.mark.parametrize("option", ["--product-count", "--embedding-count"])
def test_it_accepts_a_number_that_is_right(staging: Path, option: str) -> None:
    assert _bundle(staging, option, "2").exit_code == 0


def test_it_refuses_an_index_made_from_another_list(staging: Path) -> None:
    _write_products(staging, ["SOCK-1", "LAMP-1"])
    _assert_refused(staging, _bundle(staging), "edgereco index")


def test_it_refuses_a_list_without_an_index(staging: Path) -> None:
    (staging / "vector" / "state.json").unlink()
    _assert_refused(staging, _bundle(staging), "edgereco index")


def test_it_refuses_a_list_with_more_pieces_than_a_browser_accepts(
    staging: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert _bundle(staging).exit_code == 0
    pieces = {piece.hash for entry in _signed_list(staging).files for piece in entry.chunks}
    (tmp_path / "origin" / "latest").unlink()

    monkeypatch.setattr(piece_limit, "MAX_DIFFERENT_PIECES", len(pieces) - 1)
    _assert_refused(staging, _bundle(staging), "too big", "shopper's browser")

    monkeypatch.setattr(piece_limit, "MAX_DIFFERENT_PIECES", len(pieces))
    assert _bundle(staging).exit_code == 0


def test_the_guide_names_the_same_number_of_products_as_the_refusal() -> None:
    guide = Path(__file__).resolve().parents[3] / "docs" / "QUICKSTART.md"
    assert f"about {piece_limit.USUAL_PRODUCTS:,} products" in guide.read_text(encoding="utf-8")
