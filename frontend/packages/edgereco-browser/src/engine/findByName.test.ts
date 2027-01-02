// @vitest-environment node
//
// The promise this file guards: type the name of any product and it comes first, whichever
// shard holds it and however alike its neighbours are. And a search whose words the meaning
// finds by itself keeps the page it had.
//
// The store is made up: 96 products in eight shards, whose names differ from their neighbours'
// by one word or one number. A search for a name is told it means the wrong shard, because
// that is how names used to get lost: the shard holding the product was never opened.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shardWordsTable } from "./__fixtures__/shardWordsTable";
import { CatalogueDb } from "./catalogueDb";
import { openCatalogueSql } from "./catalogueSql";
import { createSearchEngine, type SearchEngine } from "./searchEngine";
import { lazyShardWords } from "./shardWords";

const BRANDS = ["Barnaby Wags", "Kinetolux", "Talvi & Mond"];
const EXTRAS = ["With Divider", "Double Door"];
const SMALL = ["24 inch", "30 inch"];
const LARGE = ["36 inch", "42 inch"];

/** One holds an apostrophe and a hyphen; two are told apart by a word as small as "no". */
const THINGS = [
	"Metal Crate for Dogs",
	"The Dog's Fold-Up Bed",
	"Crew Socks for Men",
	"No Show Socks for Men",
];

/** The names in each shard: one kind of thing, small or large. */
const STORE = THINGS.flatMap((thing) =>
	[SMALL, LARGE].map((sizes) => ({ thing, sizes })),
).map(({ thing, sizes }) =>
	BRANDS.flatMap((brand) =>
		sizes.flatMap((size) =>
			EXTRAS.map((extra) => `${brand} ${thing} | ${size} | ${extra}`),
		),
	),
);
const SHARDS = STORE.length;
/** Every search runs real SQL in up to four shards, which a busy CI runner does slowly. */
const TIMEOUT_MS = 60_000;

/** The direction of one shard: where the meaning of its products points. */
function towards(shard: number): Float32Array {
	const vector = new Float32Array(SHARDS);
	vector[shard % SHARDS] = 1;
	return vector;
}

/** One shard as published, and how many of its products hold each word. */
async function publishShard(
	titles: ReadonlyArray<string>,
	shard: number,
): Promise<{
	readonly bytes: Uint8Array;
	readonly held: ReadonlyMap<string, number>;
}> {
	const sql = await openCatalogueSql();
	const db = await CatalogueDb.open(sql, SHARDS);
	const vectors = new Float32Array(titles.length * SHARDS);
	titles.forEach((_, row) => {
		vectors.set(towards(shard), row * SHARDS);
	});
	const products = titles.map((title, row) => ({
		id: `S0${shard}-${title}`,
		title,
		category: "Dogs & Camp",
		tags: [],
		brand: "",
		popularity_score: ((row * 7) % 10) / 10,
	}));
	await db.replace({ products, vectors });
	await sql.exec(
		"CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, products_fts, row)",
	);
	const words = await sql.query("SELECT term, doc FROM temp.words");
	const bytes = await sql.exportDatabase?.();
	await db.dispose();
	if (bytes === undefined) throw new Error("this SQLite cannot export");
	return {
		bytes,
		held: new Map(words.map(({ term, doc }) => [String(term), Number(doc)])),
	};
}

describe("finding a product by its name", () => {
	let meant = 0;
	let engine: SearchEngine;
	let olderEngine: SearchEngine;

	beforeAll(async () => {
		const shards = await Promise.all(STORE.map(publishShard));
		const words = new Set(shards.flatMap(({ held }) => [...held.keys()]));
		const table = shardWordsTable(
			STORE.map((titles) => titles.length),
			Object.fromEntries(
				[...words].map((word) => [
					word,
					shards.map(({ held }) => held.get(word) ?? 0),
				]),
			),
		);
		const meta = {
			embedding_dim: SHARDS,
			embedding_count: STORE.flat().length,
		};
		const open = (readTable: () => Promise<Uint8Array | undefined>) =>
			createSearchEngine(
				{
					meta: new TextEncoder().encode(JSON.stringify(meta)),
					state: new Uint8Array(),
					embeddings: new Uint8Array(),
					products: new Uint8Array(),
					shardedSqlite: {
						shardCount: SHARDS,
						centroids: Float32Array.from(
							STORE.flatMap((_, shard) => [...towards(shard)]),
						),
						shardWords: lazyShardWords(readTable, SHARDS),
						shardChunks: async function* (shard) {
							yield shards[shard]?.bytes ?? new Uint8Array();
						},
					},
				},
				{ embed: async () => towards(meant) },
			);
		engine = await open(async () => table);
		olderEngine = await open(async () => undefined);
	}, TIMEOUT_MS);

	afterAll(async () => {
		await engine.dispose();
		await olderEngine.dispose();
	});

	/** The names `store` answers with when a search means the products of `shard`. */
	async function names(
		store: SearchEngine,
		query: string,
		shard: number,
	): Promise<ReadonlyArray<string>> {
		meant = shard;
		const { results } = await store.search(query);
		return results.map((result) => result.product.title);
	}

	/** Type each name while meaning another shard; return those that do not come first. */
	async function lost(
		store: SearchEngine,
		namesByShard: ReadonlyArray<ReadonlyArray<string>>,
	): Promise<ReadonlyArray<string>> {
		const missed: string[] = [];
		for (const [shard, titles] of namesByShard.entries()) {
			for (const title of titles) {
				const [first] = await names(store, title, shard + 2);
				if (first !== title) missed.push(title);
			}
		}
		return missed;
	}

	it(
		"puts it first, for every product in the store",
		async () => {
			expect(await lost(engine, STORE)).toEqual([]);
		},
		TIMEOUT_MS,
	);

	it(
		"reaches only the home shard in a bundle published without the word table",
		async () => {
			const oneEach = STORE.map((titles) => titles.slice(0, 1));
			expect(await lost(olderEngine, oneEach)).toEqual(oneEach.slice(1).flat());
		},
		TIMEOUT_MS,
	);

	it.each([
		"talvi and mond the dog\u2019s fold up bed 30 inch double door",
		"Talvi & Mond the dogs fold-up bed, 30 inch, double door",
	])("puts it first as a phone writes it: %s", async (typed) => {
		const [first] = await names(engine, typed, 0);
		expect(first).toBe(
			"Talvi & Mond The Dog's Fold-Up Bed | 30 inch | Double Door",
		);
	});

	it("puts it first when one of its words is mistyped", async () => {
		const typed = "kinetolux metal crete 42 inch double door";
		const [first] = await names(engine, typed, 4);
		expect(first).toBe(
			"Kinetolux Metal Crate for Dogs | 42 inch | Double Door",
		);
	});

	it("counts every word, so that no show socks are not just any socks", async () => {
		const found = await names(engine, "no show socks for men", 4);
		expect(found).toHaveLength(10);
		for (const name of found) expect(name).toContain("No Show Socks for Men");
	});

	it("puts products that hold every word above the page the meaning found, which stays", async () => {
		const query = "kinetolux crew 36";
		const found = await names(engine, query, 0);
		expect(found.slice(0, 2).sort()).toEqual([
			"Kinetolux Crew Socks for Men | 36 inch | Double Door",
			"Kinetolux Crew Socks for Men | 36 inch | With Divider",
		]);
		const before = await names(olderEngine, query, 0);
		expect(found.slice(2)).toEqual(before.slice(0, 8));
	});

	it.each([
		["a kind of thing", "metal crate", 0],
		["a thing for someone", "crew socks for men", 4],
		["a word mistyped", "metal crete for dogs", 0],
	])(
		"changes nothing where the meaning finds the words: %s",
		async (_, query, shard) => {
			meant = shard;
			expect(await engine.search(query)).toEqual(
				await olderEngine.search(query),
			);
		},
	);
});
