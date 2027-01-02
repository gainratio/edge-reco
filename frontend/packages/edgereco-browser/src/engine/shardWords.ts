// Ranks shards by the words of a search, from the published `shard_words.bin`
// (built and described in backend/src/edgereco/catalog/shard_words.py).
//
// The score is GlOSS (Gravano et al. 1999): how many products in the shard are
// expected to hold every word typed, were the words independent of each other:
//
//   products x (holding word 1 / products) x (holding word 2 / products) x ...
//
// A rare word, such as a brand, decides; a word most shards share changes little.
// Cells are logarithms, so the product above is a sum of bytes.

import { ftsTokens } from "./wordMatch";

/** Which shards hold which words: one row of cells per word, one cell per shard. */
export interface ShardWords {
	readonly shardCount: number;
	readonly rowOf: ReadonlyMap<string, number>;
	readonly cells: Uint8Array;
}

/** Every product holds the empty word, so its cells count the products in each shard. */
const EMPTY_WORD = "";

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
		words[0] !== EMPTY_WORD ||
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
 * A bundle's word table, read when first asked for instead of when the store opens, then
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

/** The words of `query` that some product holds, each once: a typing mistake is not one. */
export function knownWords(
	query: string,
	{ rowOf }: ShardWords,
): ReadonlyArray<string> {
	return [...new Set(ftsTokens(query))].filter((word) => rowOf.has(word));
}

/**
 * The `shards` that hold each of `words`, first the one that should have most products with
 * all of them. Shards the words cannot tell apart keep the order given. No words, no shards.
 */
export function rankShardsByWords(
	words: ReadonlyArray<string>,
	{ shardCount, rowOf, cells }: ShardWords,
	shards: ReadonlyArray<number>,
): ReadonlyArray<number> {
	if (words.length === 0) return [];
	const cell = (word: string, shard: number): number => {
		const row = rowOf.get(word);
		return row === undefined ? 0 : (cells[row * shardCount + shard] ?? 0);
	};
	const score = (shard: number): number => {
		const products = cell(EMPTY_WORD, shard);
		return words.reduce(
			(sum, word) => sum + cell(word, shard) - products,
			products,
		);
	};
	return shards
		.filter((shard) => words.every((word) => cell(word, shard) > 0))
		.sort((a, b) => score(b) - score(a));
}
