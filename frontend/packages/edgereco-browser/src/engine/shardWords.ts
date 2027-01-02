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

/** Which shards hold which words: one row of cells per word, one cell per shard. */
export interface ShardWords {
	readonly shardCount: number;
	readonly rowOf: ReadonlyMap<string, number>;
	readonly cells: Uint8Array;
}

/** Every product holds the empty word, so its row counts the products per shard. */
const EVERY_PRODUCT_ROW = 0;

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
 * Split text into words exactly as the keyword index does: SQLite FTS5
 * `unicode61 remove_diacritics 2 tokenchars "-'"` folds case and accents and
 * splits on anything that is not a letter, digit, '-' or "'".
 * relevanceExport.test.ts proves it against FTS5 over a whole catalogue.
 */
export function ftsTokens(text: string): ReadonlyArray<string> {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.split(/[^\p{L}\p{N}'-]+/u)
		.filter((token) => token.length > 0);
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
	const rows = [...new Set(ftsTokens(query))]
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
