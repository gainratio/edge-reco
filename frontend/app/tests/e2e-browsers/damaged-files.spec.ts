import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
	canonicalBytes,
	type IndexManifest,
	pointerSigningBytes,
	type VersionPointer,
} from "@gainratio/browser";
import { expect, type Page, test } from "@playwright/test";
import { shardWordsTable } from "../../../packages/edgereco-browser/src/engine/__fixtures__/shardWordsTable";
// @ts-expect-error -- plain-ESM harness, no types (same shape as tests/e2e-c1/catalog-server.mjs).
import { startPagesServer } from "../e2e-offline/pages-server.mjs";
import { LAUNCH } from "../launch";

/**
 * A file damaged on its way must not break the store for good.
 *
 * A browser keeps every piece of the catalog for a year, a damaged one included. Found
 * 2027-01-01: it was then read again at every search, also after a reload, so one bad piece
 * of the word table stopped all searching until the shopper cleared the browser's data.
 *
 * Here a product can only be found through the word table: searches mean nothing (the
 * embedder is a stub), so its words alone lead to its shard. The bundle is the built one plus
 * a table that knows that product, signed with a key made for the test.
 */

/** Where the product is: any shard but the first, which every search opens. */
const SHARD_FILE = "shards/shard_01.sqlite";
const TABLE_FILE = "shard_words.bin";

const DAMAGE: ReadonlyArray<readonly [string, (right: Buffer) => Buffer]> = [
	[
		"with one changed byte",
		([first = 0, ...rest]) => Buffer.from([~first, ...rest]),
	],
	["cut short", (right) => right.subarray(0, right.length >> 1)],
];

const sha256 = (bytes: Uint8Array): string =>
	createHash("sha256").update(bytes).digest("hex");

/** What the site answers instead of the built file, by path. */
const instead = new Map<string, Uint8Array>();
let site: { readonly url: string; close(): Promise<void> };
/** The product's name, and the right bytes of one piece of each file it is found through. */
let title: string;
let tablePiece: readonly [string, Buffer];
let shardPiece: readonly [string, Buffer];

test.beforeAll(async () => {
	const dist = join(dirname(test.info().config.configFile ?? ""), "dist");
	const built = (path: string): Buffer => readFileSync(join(dist, path));
	const latest: VersionPointer = JSON.parse(built("bundle/latest").toString());
	const manifest: IndexManifest = JSON.parse(
		built(`bundle/manifest/${latest.manifest_hash}`).toString(),
	);
	const shards = manifest.files.filter(({ path }) =>
		path.startsWith("shards/"),
	);
	const shard = shards.find(({ path }) => path === SHARD_FILE);
	if (shard === undefined) throw new Error(`the build has no ${SHARD_FILE}`);
	const pieces = shard.chunks.map(({ hash }) => `/bundle/chunk/${hash}`);
	shardPiece = [pieces[0] ?? "", built(pieces[0] ?? "")];

	const file = test.info().outputPath("shard.sqlite");
	writeFileSync(
		file,
		Buffer.concat(pieces.map((path) => zstdDecompressSync(built(path)))),
	);
	const db = new DatabaseSync(file);
	db.exec(
		"CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, products_fts, instance)",
	);
	title = String(db.prepare("SELECT title FROM products").get()?.title);
	const words = db
		.prepare(
			"SELECT DISTINCT term FROM temp.words WHERE col = 'title' AND doc = (SELECT min(rowid) FROM products)",
		)
		.all();
	db.close();

	const table = shardWordsTable(
		shards.map(() => 1),
		Object.fromEntries(
			words.map(({ term }) => [
				String(term),
				shards.map(({ path }) => (path === SHARD_FILE ? 1 : 0)),
			]),
		),
	);
	const hash = sha256(table);
	tablePiece = [`/bundle/chunk/${hash}`, zstdCompressSync(table)];
	const withTable = canonicalBytes({
		...manifest,
		files: [
			...manifest.files.filter(({ path }) => path !== TABLE_FILE),
			{
				...shard,
				path: TABLE_FILE,
				size: table.length,
				file_sha256: hash,
				chunks: [{ hash, size: table.length }],
			},
		],
	});
	const key = generateKeyPairSync("ed25519");
	const pointer = { ...latest, manifest_hash: sha256(withTable) };
	const signature = sign(null, pointerSigningBytes(pointer), key.privateKey);
	instead.set(`/bundle/manifest/${pointer.manifest_hash}`, withTable);
	instead.set(
		"/bundle/latest",
		Buffer.from(
			JSON.stringify({ ...pointer, signature: signature.toString("base64") }),
		),
	);
	instead.set(
		"/public.key",
		key.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
	);
	site = await startPagesServer({ root: dist, instead });
});

test.afterAll(async () => {
	await site?.close();
});

/** Type `query` and wait for the store to have answered it. */
async function search(page: Page, query: string): Promise<void> {
	await page.getByRole("searchbox", { name: "Search products" }).fill(query);
	await expect(page.locator(".results-cue")).toContainText(query);
}

for (const [how, damaged] of DAMAGE) {
	test(`a piece ${how} is never used, and is replaced once the site is right again`, async ({
		page,
	}) => {
		await page.addInitScript(() => {
			window.__edgeprocDemoTestHooks = {
				makeEmbedder: () => ({ embed: async () => new Float32Array(384) }),
			};
		});
		const refusal = page.getByRole("alert");
		const titles = page.locator("main .card__title");
		const found = titles.filter({ hasText: title });
		for (const [path, right] of [tablePiece, shardPiece]) {
			instead.set(path, damaged(right));
			const { headers } = await fetch(`${site.url}${path}`);
			expect(headers.get("cache-control")).toContain("max-age=31536000");
		}
		await page.goto(site.url);
		await page.getByRole("button", { name: LAUNCH }).click();
		await expect(page.locator("main article.card").first()).toBeVisible();

		await test.step("without its word table the store still answers", async () => {
			await search(page, title);
			await expect(refusal).toHaveCount(0);
			await expect(found).toHaveCount(0);
		});
		await test.step("with the table right it opens the shard, and refuses its bad piece", async () => {
			instead.set(...tablePiece);
			await page.getByRole("searchbox").fill(title.toUpperCase());
			await expect(refusal).toBeVisible();
			await expect(found).toHaveCount(0);
		});
		await test.step("with the shard right too, the next search finds the product", async () => {
			instead.set(...shardPiece);
			await search(page, title.toLowerCase());
			await expect(titles.first()).toHaveText(title);
			await expect(refusal).toHaveCount(0);
		});
	});
}
