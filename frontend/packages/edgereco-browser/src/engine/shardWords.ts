// Ranks shards by the words of a search, from the published `shard_words.bin`
// (built and described in backend/src/edgereco/catalog/shard_words.py).
//
// The score is GlOSS (Gravano et al. 1999): how many products in the shard are
// expected to hold every word typed, were the words independent of each other:
//
//   products x (holding word 1 / products) x (holding word 2 / products) x ...
//
// A rare word, such as a brand, decides; a word most shards share changes little, and
// words that do not tell products apart, such as "for", are left out.
// Cells are logarithms, so the product above is a sum of bytes.

import { contentWords } from "./wordMatch";

/** Which shards hold which words: one row of cells per word, one cell per shard. */
export interface ShardWords {
	readonly shardCount: number;
	readonly rowOf: ReadonlyMap<string, number>;
	readonly cells: Uint8Array;
}

/** Every product holds the empty word, so its row counts the products per shard. */
const EVERY_PRODUCT_ROW = 0;

/** A table that knows no word, so it never ranks a shard. */
const NO_WORDS: ShardWords = {
	shardCount: 0,
	rowOf: new Map(),
	cells: new Uint8Array(),
};

/** Read `shard_words.bin`, refusing one that does not fit `shardCount` shards. */
export function parseShardWords(
	bytes: Uint8Array,
	shardCount: number,
): ShardWords {
	const end = bytes.indexOf(0);
	const text = new TextDecoder("utf-8", { fatal: true }).decode(
		bytes.subarray(0, Math.max(0, end)),
	);
	const words = text.split("\n");
	const cells = bytes.subarray(end + 1);
	if (
		end < 0 ||
		words[EVERY_PRODUCT_ROW] !== "" ||
		cells.length !== words.length * shardCount
	) {
		throw new RangeError(`shard word table does not fit ${shardCount} shards`);
	}
	return {
		shardCount,
		rowOf: new Map(words.map((word, row) => [word, row])),
		cells,
	};
}

/**
 * A bundle's word table, read at the first search instead of when the store opens, then
 * kept. A bundle published before the table existed gives one that knows no word. So does
 * a table that cannot be read or is damaged, until a later search gets a good one: it only
 * decides which shards to open, and what those hold is checked on its own.
 */
export function lazyShardWords(
	read: () => Promise<Uint8Array | undefined>,
	shardCount: number,
): () => Promise<ShardWords> {
	let table: Promise<ShardWords> | undefined;
	return async () => {
		table ??= read().then((bytes) =>
			bytes === undefined ? NO_WORDS : parseShardWords(bytes, shardCount),
		);
		try {
			return await table;
		} catch (error) {
			table = undefined;
			console.warn(
				"[edge-reco] no word table yet: searching by meaning alone",
				error,
			);
			return NO_WORDS;
		}
	};
}

/**
 * Sort `shards` by how many products holding every word of `query` each should
 * have. Shards the words cannot tell apart keep the order given. Words no product
 * holds are ignored; when that is all of them, there is nothing to rank by: [].
 */
export function rankShardsByWords(
	query: string,
	{ shardCount, rowOf, cells }: ShardWords,
	shards: ReadonlyArray<number>,
): ReadonlyArray<number> {
	const rows = contentWords(query)
		.map((word) => rowOf.get(word))
		.filter((row) => row !== undefined);
	if (rows.length === 0) {
		return [];
	}
	const cell = (row: number, shard: number): number =>
		cells[row * shardCount + shard] ?? 0;
	const score = (shard: number): number => {
		const products = cell(EVERY_PRODUCT_ROW, shard);
		return rows.reduce(
			(sum, row) => sum + cell(row, shard) - products,
			products,
		);
	};
	return [...shards].sort((a, b) => score(b) - score(a));
}
