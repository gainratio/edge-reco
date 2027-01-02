// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { IntegrityError, NetworkError } from "../gainratio";
import { shardWordsTable } from "./__fixtures__/shardWordsTable";
import {
	lazyShardWords,
	parseShardWords,
	rankShardsByWords,
	type ShardWords,
} from "./shardWords";

/** The same bytes backend/tests/unit/catalog/test_shard_words.py builds from two shards. */
const PUBLISHED = Uint8Array.from([
	...new TextEncoder().encode("\nbrass\nkettle\nlamp\0"),
	...[132, 128, 128, 128, 132, 0, 0, 128],
]);

describe("shard_words.bin", () => {
	it("reads the bytes the publisher writes", () => {
		const words = parseShardWords(PUBLISHED, 2);
		expect(rankShardsByWords("Brass Kettle", words, [1, 0])).toEqual([0, 1]);
		expect(rankShardsByWords("brass lamp", words, [0, 1])).toEqual([1, 0]);
	});

	it("is what the other tests write by hand", () => {
		const words = { brass: [1, 1], kettle: [2, 0], lamp: [0, 1] };
		expect(shardWordsTable([2, 1], words)).toEqual(PUBLISHED);
	});

	it.each([
		["it has no end of words", new TextEncoder().encode("\nbrass")],
		["a cell is missing", PUBLISHED.slice(0, -1)],
		["a cell too many", Uint8Array.from([...PUBLISHED, 0])],
		["the words are not text", Uint8Array.from([10, 0xff, 0, 128, 0, 0, 128])],
		["the first word is not empty", Uint8Array.from([97, 0, 128, 128])],
	])("refuses a table when %s", (_, bytes) => {
		expect(() => parseShardWords(bytes, 2)).toThrow();
	});
});

describe("rankShardsByWords", () => {
	it("puts first the shard expected to hold most products with every word", () => {
		// Of 1,000 products each: shard 0 expects 100 x 10 / 1,000 = 1 brass kettle,
		// shard 1 expects 40 x 40 / 1,000 = 1.6, shard 2 expects 500 x 1 / 1,000 = 0.5.
		const words = parseShardWords(
			shardWordsTable([1000, 1000, 1000], {
				brass: [100, 40, 500],
				kettle: [10, 40, 1],
			}),
			3,
		);
		expect(rankShardsByWords("brass kettle", words, [0, 1, 2])).toEqual([
			1, 0, 2,
		]);
	});

	it("lets a rare word decide over one that is everywhere", () => {
		const words = parseShardWords(
			shardWordsTable([1000, 1000], { inch: [900, 400], talvimond: [0, 12] }),
			2,
		);
		expect(rankShardsByWords("Talvimond 30 inch", words, [0, 1])).toEqual([
			1, 0,
		]);
	});

	it("pays no attention to little words", () => {
		const words = parseShardWords(
			shardWordsTable([1000, 1000], {
				hose: [90, 40],
				for: [1, 900],
				garden: [90, 90],
			}),
			2,
		);
		expect(rankShardsByWords("hose for garden", words, [1, 0])).toEqual([0, 1]);
	});

	it("looks for the thing asked for, not for the words that ask", () => {
		const words = parseShardWords(
			shardWordsTable([1000, 1000], {
				please: [60, 0],
				show: [300, 0],
				me: [300, 0],
				zager: [0, 20],
				guitar: [5, 100],
			}),
			2,
		);
		expect(
			rankShardsByWords("please show me the zager guitar", words, [0, 1]),
		).toEqual([1, 0]);
	});

	it("puts a shard with every word typed before one that lacks a word but is full of the rest", () => {
		const words = parseShardWords(
			shardWordsTable([1000, 1000], {
				talvimond: [0, 1],
				dog: [900, 1],
				crate: [900, 1],
			}),
			2,
		);
		expect(rankShardsByWords("talvimond dog crate", words, [0, 1])).toEqual([
			1, 0,
		]);
	});

	it("does not reward a shard for being large", () => {
		const words = parseShardWords(
			shardWordsTable([40000, 1000], { dog: [400, 100], crate: [400, 100] }),
			2,
		);
		expect(rankShardsByWords("dog crate", words, [0, 1])).toEqual([1, 0]);
	});

	it("keeps the order it was given between shards the words cannot tell apart", () => {
		const words = parseShardWords(
			shardWordsTable([8, 8, 8], { mug: [2, 2, 2] }),
			3,
		);
		expect(rankShardsByWords("mug", words, [2, 0, 1])).toEqual([2, 0, 1]);
	});

	it("ignores a word no product holds, such as a typing mistake", () => {
		const words = parseShardWords(shardWordsTable([8, 8], { dog: [1, 4] }), 2);
		expect(rankShardsByWords("dog crete", words, [0, 1])).toEqual([1, 0]);
	});

	it("names no shard when it knows none of the words", () => {
		const words = parseShardWords(shardWordsTable([8, 8], { dog: [1, 4] }), 2);
		expect(rankShardsByWords("crete & co", words, [0, 1])).toEqual([]);
		expect(rankShardsByWords(" ", words, [0, 1])).toEqual([]);
	});
});

describe("lazyShardWords", () => {
	const shardsWithALamp = (words: ShardWords) =>
		rankShardsByWords("brass lamp", words, [0, 1]);

	it("reads the table at the first search, not before, and keeps it", async () => {
		let reads = 0;
		const words = lazyShardWords(async () => {
			reads += 1;
			return PUBLISHED;
		}, 2);
		expect(reads).toBe(0);
		expect(shardsWithALamp(await words())).toEqual([1, 0]);
		await words();
		expect(reads).toBe(1);
	});

	it("knows no word when the bundle was published without a table", async () => {
		const words = lazyShardWords(async () => undefined, 2);
		expect(shardsWithALamp(await words())).toEqual([]);
	});

	it.each([
		["is out of reach", () => Promise.reject(new NetworkError("offline"))],
		["arrives damaged", () => Promise.reject(new IntegrityError("damaged"))],
		["has other shards", async () => shardWordsTable([5, 5, 5], {})],
	])(
		"knows no word while the table %s, says so, and asks again at the next search",
		async (_, failing) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			let read: () => Promise<Uint8Array> = failing;
			const words = lazyShardWords(() => read(), 2);
			expect(shardsWithALamp(await words())).toEqual([]);
			expect(warn).toHaveBeenCalledOnce();
			read = async () => PUBLISHED;
			expect(shardsWithALamp(await words())).toEqual([1, 0]);
			warn.mockRestore();
		},
	);
});
