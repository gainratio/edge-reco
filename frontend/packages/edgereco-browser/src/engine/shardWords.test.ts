// @vitest-environment node

import { describe, expect, it } from "vitest";
import { parseShardWords, rankShardsByWords } from "./shardWords";

/** The same bytes backend/tests/unit/catalog/test_shard_words.py builds from two shards. */
const PUBLISHED = Uint8Array.from([
	...new TextEncoder().encode("\nbrass\nkettle\nlamp\0"),
	...[16, 8, 8, 8, 16, 0, 0, 8],
]);

/** A table written by hand: products per shard, then the products holding each word. */
function table(
	products: ReadonlyArray<number>,
	words: Readonly<Record<string, ReadonlyArray<number>>>,
): Uint8Array {
	const cell = (count: number) =>
		Math.round(8 * Math.log2(Math.max(2 * count, 1)));
	return Uint8Array.from([
		...new TextEncoder().encode(`${["", ...Object.keys(words)].join("\n")}\0`),
		...[products, ...Object.values(words)].flat().map(cell),
	]);
}

describe("shard_words.bin", () => {
	it("reads the bytes the publisher writes", () => {
		const words = parseShardWords(PUBLISHED, 2);
		expect(rankShardsByWords("Brass Kettle", words, [1, 0])).toEqual([0, 1]);
		expect(rankShardsByWords("brass lamp", words, [0, 1])).toEqual([1, 0]);
	});

	it.each([
		["it has no end of words", new TextEncoder().encode("\nbrass")],
		["a cell is missing", PUBLISHED.slice(0, -1)],
		["a cell too many", Uint8Array.from([...PUBLISHED, 0])],
		["the words are not text", Uint8Array.from([10, 0xff, 0, 8, 8, 8, 8])],
		["the first word is not empty", Uint8Array.from([97, 0, 8, 8])],
	])("refuses a table when %s", (_, bytes) => {
		expect(() => parseShardWords(bytes, 2)).toThrow();
	});
});

describe("rankShardsByWords", () => {
	it("puts first the shard expected to hold most products with every word", () => {
		// Of 1,000 products each: shard 0 expects 100 x 10 / 1,000 = 1 brass kettle,
		// shard 1 expects 40 x 40 / 1,000 = 1.6, shard 2 expects 500 x 1 / 1,000 = 0.5.
		const words = parseShardWords(
			table([1000, 1000, 1000], { brass: [100, 40, 500], kettle: [10, 40, 1] }),
			3,
		);
		expect(rankShardsByWords("brass kettle", words, [0, 1, 2])).toEqual([
			1, 0, 2,
		]);
	});

	it("lets a rare word decide over one that is everywhere", () => {
		const words = parseShardWords(
			table([1000, 1000], { inch: [900, 400], talvimond: [0, 12] }),
			2,
		);
		expect(rankShardsByWords("Talvimond 30 inch", words, [0, 1])).toEqual([
			1, 0,
		]);
	});

	it("does not reward a shard for being large", () => {
		const words = parseShardWords(
			table([40000, 1000], { dog: [400, 100], crate: [400, 100] }),
			2,
		);
		expect(rankShardsByWords("dog crate", words, [0, 1])).toEqual([1, 0]);
	});

	it("keeps the order it was given between shards the words cannot tell apart", () => {
		const words = parseShardWords(table([8, 8, 8], { mug: [2, 2, 2] }), 3);
		expect(rankShardsByWords("mug", words, [2, 0, 1])).toEqual([2, 0, 1]);
	});

	it("ignores a word no product holds, such as a typing mistake", () => {
		const words = parseShardWords(table([8, 8], { dog: [1, 4] }), 2);
		expect(rankShardsByWords("dog crete", words, [0, 1])).toEqual([1, 0]);
	});

	it("names no shard when it knows none of the words", () => {
		const words = parseShardWords(table([8, 8], { dog: [1, 4] }), 2);
		expect(rankShardsByWords("crete & co", words, [0, 1])).toEqual([]);
		expect(rankShardsByWords(" ", words, [0, 1])).toEqual([]);
	});
});
