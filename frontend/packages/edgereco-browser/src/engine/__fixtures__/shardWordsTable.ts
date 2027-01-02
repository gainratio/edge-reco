// TEST-ONLY. Writes `shard_words.bin` as backend/src/edgereco/catalog/shard_words.py does;
// shardWords.test.ts holds the two writers to the same bytes.

const cell = (products: number): number =>
	products === 0 ? 0 : 128 + Math.round(4 * Math.log2(products));

/** From the number of products in each shard, and how many of them hold each word. */
export function shardWordsTable(
	products: ReadonlyArray<number>,
	words: Readonly<Record<string, ReadonlyArray<number>>>,
): Uint8Array {
	return Uint8Array.from([
		...new TextEncoder().encode(`${["", ...Object.keys(words)].join("\n")}\0`),
		...[products, ...Object.values(words)].flat().map(cell),
	]);
}
