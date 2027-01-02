"""The word table that lets the words of a search choose which shards to open."""

from __future__ import annotations

import sqlite3
from contextlib import closing

import numpy as np

from edgereco.catalog.shard_words import build_shard_words
from edgereco.catalog.sharded_bundle import ProductRow, build_shard_sqlite


def _shard(*titles: str, price: float = 9.99) -> bytes:
    """A real shard with one product per title; only the titles carry words."""
    rows: list[ProductRow] = [
        (row, f"S00-{row}", title, "", "", "", "[]", "", price, 0.5, 0.5, "", b"")
        for row, title in enumerate(titles)
    ]
    return build_shard_sqlite(rows, np.eye(384, dtype=np.float32)[: len(rows)])


def _read(table: bytes, n_shards: int) -> dict[str, tuple[int, ...]]:
    """Read the file as documented: the words, a zero byte, then a row of cells per word."""
    text, _, cells = table.partition(b"\0")
    words = text.decode("utf-8").split("\n")
    assert len(cells) == len(words) * n_shards
    return {word: tuple(cells[i * n_shards :][:n_shards]) for i, word in enumerate(words)}


def _products_matching(shard: bytes, word: str) -> int:
    """How many products the shard's own keyword index finds for one word."""
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(shard)
        sql = "SELECT count(*) FROM products_fts WHERE products_fts MATCH ?"
        (count,) = db.execute(sql, (f'"{word}"',)).fetchone()
        return int(count)


def test_the_file_is_the_bytes_the_browser_reads() -> None:
    """The browser's ``shardWords.test.ts`` pins these same bytes."""
    table = build_shard_words([_shard("Brass Kettle", "Kettle"), _shard("Brass Lamp")])
    assert table == b"\nbrass\nkettle\nlamp\0" + bytes([132, 128, 128, 128, 132, 0, 0, 128])


def test_a_cell_starts_at_128_and_grows_by_four_each_time_the_count_doubles() -> None:
    shards = [_shard(*["Kettle"] * count) for count in (1, 2, 3, 4, 64)]
    assert _read(build_shard_words(shards), len(shards))["kettle"] == (128, 132, 134, 136, 152)


def test_the_empty_word_counts_every_product() -> None:
    shards = [_shard("Kettle", "Lamp", "Mug", "Rug"), _shard("Lamp")]
    assert _read(build_shard_words(shards), 2)[""] == (136, 128)


def test_an_empty_shard_holds_no_word() -> None:
    shards = [_shard(), _shard("Kettle")]
    with np.errstate(all="raise"):
        table = build_shard_words(shards)
    assert _read(table, 2) == {"": (0, 128), "kettle": (0, 128)}


def test_words_are_split_as_the_shards_own_keyword_index_splits_them() -> None:
    # Accents, a dot inside a size, a hyphen, an apostrophe, a bare symbol, two more alphabets.
    titles = ("Crème Brûlée Torch", "Mug | 6.1-inch", "Dog's T-Shirt & Hat", "Чайник 日本語 NO.5")
    shard = _shard(*titles)
    _, *words = _read(build_shard_words([shard]), 1)
    assert " ".join(words) == (
        "1-inch 5 6 brulee creme dog's hat mug no t-shirt torch чайник 日本語"
    )
    assert [_products_matching(shard, word) for word in words] == [1] * len(words)


def test_a_price_change_leaves_the_table_as_it_was() -> None:
    """The demo's price update re-signs one shard; the word table must not travel with it."""
    assert build_shard_words([_shard("Kettle")]) == build_shard_words([_shard("Kettle", price=1.0)])
