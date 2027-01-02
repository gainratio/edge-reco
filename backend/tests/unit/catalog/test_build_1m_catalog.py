"""The script that builds and signs the store, run twice on a store of 1,080 products."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pytest
from edgeproc.bundles.manifest import VersionPointer
from edgeproc.bundles.signing import generate_keypair
from tests.committed_bundles import CommittedBundle
from tests.fake_encoder import FakeEncoder
from tests.signing import save_seed

from edgereco.catalog.publish import SequenceNotIncreasingError
from scripts.build_1m_catalog import Targets, build, main

#: The 720 a visitor can browse, and one on each of the 360 shelves.
_PRODUCTS = 720 + 360


def _files(folder: Path) -> dict[str, bytes]:
    return {
        path.relative_to(folder).as_posix(): path.read_bytes()
        for path in folder.rglob("*")
        if path.is_file()
    }


@dataclass(frozen=True)
class _Built:
    """Where the store was built twice, and what the first build left there."""

    targets: Targets
    key: Path
    first_store: dict[str, bytes]
    first_update: dict[str, bytes]


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> _Built:
    folder = tmp_path_factory.mktemp("built")
    targets, key = Targets.under(folder / "out"), folder / "private.key"
    save_seed(generate_keypair()[0].private_bytes_raw(), key)
    build(targets, key, FakeEncoder(), products=_PRODUCTS)
    first = _files(targets.catalog), _files(targets.delta)
    (targets.catalog / "chunk" / "left-over").write_bytes(b"from an older store")
    build(targets, key, FakeEncoder(), products=_PRODUCTS)
    return _Built(targets, key, *first)


def _sequence(folder: dict[str, bytes]) -> int | None:
    return VersionPointer.model_validate_json(folder["latest"]).sequence


def test_a_second_build_makes_the_same_bytes(built: _Built) -> None:
    store, update = _files(built.targets.catalog), _files(built.targets.delta)
    assert store | {"latest": b""} == built.first_store | {"latest": b""}
    assert update | {"latest": b""} == built.first_update | {"latest": b""}


def test_every_build_counts_on_so_that_returning_visitors_accept_it(built: _Built) -> None:
    assert [_sequence(built.first_store), _sequence(built.first_update)] == [1, 2]
    now = _files(built.targets.catalog), _files(built.targets.delta)
    assert [_sequence(folder) for folder in now] == [3, 4]


def test_the_store_holds_exactly_what_its_manifest_names(built: _Built) -> None:
    store = CommittedBundle(built.targets.catalog)
    assert store.stored_chunks == store.named_chunks


def test_the_update_holds_exactly_the_chunks_the_store_lacks(built: _Built) -> None:
    store, update = CommittedBundle(built.targets.catalog), CommittedBundle(built.targets.delta)
    assert update.stored_chunks == update.named_chunks - store.named_chunks
    assert 1 <= len(update.stored_chunks) <= 3


def test_the_web_server_gets_every_picture_the_store_uses(built: _Built) -> None:
    signed = {file.path for file in CommittedBundle(built.targets.catalog).manifest.files}
    served = {f"images/{name}" for name in _files(built.targets.images)}
    assert served == {path for path in signed if path.startswith("images/")}


def test_another_key_cannot_replace_the_store(built: _Built, tmp_path: Path) -> None:
    save_seed(generate_keypair()[0].private_bytes_raw(), tmp_path / "other.key")
    before = _files(built.targets.catalog)
    with pytest.raises(SequenceNotIncreasingError):
        build(built.targets, tmp_path / "other.key", FakeEncoder(), products=_PRODUCTS)
    assert _files(built.targets.catalog) == before


def test_a_store_too_small_to_fill_every_shelf_is_refused(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    asked = ["--products", "1079", "--output", str(tmp_path), "--key", str(tmp_path / "no.key")]
    monkeypatch.setattr("sys.argv", ["build_1m_catalog.py", *asked])
    with pytest.raises(SystemExit):
        main()
    assert "--products must be 1,080 or more" in capsys.readouterr().err
