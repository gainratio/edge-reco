// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { IntegrityError, NetworkError } from "../gainratio";
import { shardWordsTable } from "./__fixtures__/shardWordsTable";
import {
	knownWords,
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
		const table = parseShardWords(PUBLISHED, 2);
		expect(rankShardsByWords(["brass", "kettle"], table, [1, 0])).toEqual([0]);
		expect(rankShardsByWords(["lamp"], table, [0, 1])).toEqual([1]);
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

describe("knownWords", () => {
	const table = parseShardWords(PUBLISHED, 2);

	it("are the words typed, each once, split as the keyword index splits them", () => {
		expect(knownWords("Brass LAMP, brass", table)).toEqual(["brass", "lamp"]);
	});

	it("leave out a word no product holds, such as a typing mistake", () => {
		expect(knownWords("brass ketle", table)).toEqual(["brass"]);
	});
});

describe("rankShardsByWords", () => {
	it("puts first the shard expected to hold most products with every word", () => {
		// Of 1,000 products each: shard 0 expects 100 x 10 / 1,000 = 1 brass kettle,
		// shard 1 expects 40 x 40 / 1,000 = 1.6, shard 2 expects 500 x 1 / 1,000 = 0.5.
		const table = parseShardWords(
			shardWordsTable([1000, 1000, 1000], {
				brass: [100, 40, 500],
				kettle: [10, 40, 1],
			}),
			3,
		);
		expect(rankShardsByWords(["brass", "kettle"], table, [0, 1, 2])).toEqual([
			1, 0, 2,
		]);
	});

	it("lets a rare word decide over one that is everywhere", () => {
		const table = parseShardWords(
			shardWordsTable([1000, 1000], { inch: [900, 400], talvimond: [1, 12] }),
			2,
		);
		expect(rankShardsByWords(["talvimond", "inch"], table, [0, 1])).toEqual([
			1, 0,
		]);
	});

	it("passes over a shard without one of the words, full of the others as it may be", () => {
		const table = parseShardWords(
			shardWordsTable([1000, 1000], {
				talvimond: [0, 1],
				dog: [900, 1],
				crate: [900, 1],
			}),
			2,
		);
		const words = ["talvimond", "dog", "crate"];
		expect(rankShardsByWords(words, table, [0, 1])).toEqual([1]);
	});

	it("does not reward a shard for being large", () => {
		const table = parseShardWords(
			shardWordsTable([40000, 1000], { dog: [400, 100], crate: [400, 100] }),
			2,
		);
		expect(rankShardsByWords(["dog", "crate"], table, [0, 1])).toEqual([1, 0]);
	});

	it("keeps the order it was given between shards the words cannot tell apart", () => {
		const table = parseShardWords(
			shardWordsTable([8, 8, 8], { mug: [2, 2, 2] }),
			3,
		);
		expect(rankShardsByWords(["mug"], table, [2, 0, 1])).toEqual([2, 0, 1]);
	});

	it("names no shard when there is no word to go by", () => {
		const table = parseShardWords(PUBLISHED, 2);
		expect(rankShardsByWords([], table, [0, 1])).toEqual([]);
	});
});

describe("lazyShardWords", () => {
	const shardsWithALamp = (table: ShardWords) =>
		rankShardsByWords(knownWords("lamp", table), table, [0, 1]);

	it("reads the table when first asked, not before, and keeps it", async () => {
		let reads = 0;
		const table = lazyShardWords(async () => {
			reads += 1;
			return PUBLISHED;
		}, 2);
		expect(reads).toBe(0);
		expect(shardsWithALamp(await table())).toEqual([1]);
		await table();
		expect(reads).toBe(1);
	});

	it("knows no word when the bundle was published without a table", async () => {
		const table = lazyShardWords(async () => undefined, 2);
		expect(shardsWithALamp(await table())).toEqual([]);
	});

	it.each([
		["is out of reach", () => Promise.reject(new NetworkError("offline"))],
		["arrives damaged", () => Promise.reject(new IntegrityError("damaged"))],
		["has other shards", async () => shardWordsTable([5, 5, 5], {})],
	])(
		"knows no word while the table %s, says so, and asks again next time",
		async (_, failing) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			let read: () => Promise<Uint8Array> = failing;
			const table = lazyShardWords(() => read(), 2);
			expect(shardsWithALamp(await table())).toEqual([]);
			expect(warn).toHaveBeenCalledOnce();
			read = async () => PUBLISHED;
			expect(shardsWithALamp(await table())).toEqual([1]);
			warn.mockRestore();
		},
	);
});
