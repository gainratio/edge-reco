"""The script that builds the two small bundles, run twice on the first 1,080 products."""

from __future__ import annotations

from collections import Counter
from itertools import islice
from pathlib import Path
from typing import Final, NamedTuple

import pytest
from edgeproc.bundles.manifest import VersionPointer
from edgeproc.bundles.signing import generate_keypair
from tests.committed_bundles import CommittedBundle
from tests.fake_encoder import FakeEncoder
from tests.signing import save_seed

from edgereco.catalog.synthetic import generate_rows, render_csv
from scripts.rebuild_example_bundle import Targets, build

#: The 720 a visitor can browse, and one on each of the 360 shelves.
_PRODUCTS: Final = 720 + 360
#: Everything a bundle can hold, besides its pictures.
_FILES: Final = {
    "catalog_meta.json",
    "catalogue.sqlite",
    "cooccurrence.json",
    "products.jsonl",
    "ranking_config.json",
    "ranking_receipt.json",
    "vector/embeddings.f32",
    "vector/index.faiss",
    "vector/state.json",
}


class _Built(NamedTuple):
    """The folders after two builds, and the manifests that the first one left."""

    targets: Targets
    first: list[str]


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> _Built:
    folder = tmp_path_factory.mktemp("small")
    targets, key = Targets(folder / "test-bundle", folder / "starter"), folder / "private.key"
    save_seed(generate_keypair()[0].private_bytes_raw(), key)
    source = folder / "catalog.csv"
    source.write_text(render_csv(islice(generate_rows(), _PRODUCTS)), encoding="utf-8")
    build(source, targets, key, FakeEncoder())
    first = [_pointer(target).manifest_hash for target in targets]
    build(source, targets, key, FakeEncoder())
    return _Built(targets, first)


def _pointer(folder: Path) -> VersionPointer:
    return VersionPointer.model_validate_json((folder / "latest").read_bytes())


def _products(folder: Path) -> list[tuple[str, ...]]:
    (database,) = CommittedBundle(folder).databases
    return list(database.query("SELECT id, category FROM products ORDER BY rowid"))


def test_a_second_build_makes_the_same_bundles_with_higher_numbers(built: _Built) -> None:
    assert [_pointer(target).manifest_hash for target in built.targets] == built.first
    assert [_pointer(target).sequence for target in built.targets] == [2, 2]


def test_the_test_bundle_holds_the_whole_csv_and_every_kind_of_file(built: _Built) -> None:
    ids = [id_ for id_, _ in _products(built.targets.test_bundle)]
    assert ids == [f"NB-{number:05d}" for number in range(1, _PRODUCTS + 1)]
    files = {file.path for file in CommittedBundle(built.targets.test_bundle).manifest.files}
    assert {path for path in files if not path.startswith("images/")} == _FILES
    assert any(path.startswith("images/") for path in files)


def test_the_starter_holds_42_products_of_every_department_and_no_pictures(built: _Built) -> None:
    products = _products(built.targets.starter)
    assert [id_ for id_, _ in products[:43]] == [
        *(f"NB-{number:05d}" for number in range(1, 43)),
        "NB-00061",
    ]
    assert set(Counter(department for _, department in products).values()) == {42}
    assert len(products) == 504
    files = {file.path for file in CommittedBundle(built.targets.starter).manifest.files}
    assert files == _FILES


def test_each_folder_holds_exactly_what_its_manifest_names(built: _Built) -> None:
    for target in built.targets:
        bundle = CommittedBundle(target)
        assert bundle.stored_chunks == bundle.named_chunks
        assert {path.name for path in target.iterdir()} == {"latest", "manifest", "chunk"}
