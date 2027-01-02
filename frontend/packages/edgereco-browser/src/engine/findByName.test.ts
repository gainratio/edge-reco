// @vitest-environment node
//
// The promise this file guards: type the name of any product and it comes first, whichever
// shard holds it and however alike its neighbours are.
//
// The store is made up: 72 products in six shards, whose names differ from their neighbours'
// by one word or one number. Every search is told it means the wrong shard, because that is
// how names used to get lost: the shard holding the product was never opened.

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

/** The names in each shard: one kind of thing, small or large. */
const STORE = ["Metal Dog Crate", "Folding Dog Bed", "Folding Camp Table"]
	.flatMap((thing) => [SMALL, LARGE].map((sizes) => ({ thing, sizes })))
	.map(({ thing, sizes }) =>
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
		category: "",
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

	/** Type each name while meaning another shard; return those that do not come first. */
	async function lost(
		store: SearchEngine,
		namesByShard: ReadonlyArray<ReadonlyArray<string>>,
	): Promise<ReadonlyArray<string>> {
		const names: string[] = [];
		for (const [shard, titles] of namesByShard.entries()) {
			meant = shard + 2;
			for (const title of titles) {
				const { results } = await store.search(title);
				if (results[0]?.product.title !== title) names.push(title);
			}
		}
		return names;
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

	it("puts every product with the words typed above those that lack one", async () => {
		meant = 0;
		const { results } = await engine.search("kinetolux camp table 36");
		const first = results.slice(0, 2).map((result) => result.product.title);
		expect(first.sort()).toEqual([
			"Kinetolux Folding Camp Table | 36 inch | Double Door",
			"Kinetolux Folding Camp Table | 36 inch | With Divider",
		]);
	});
});
