import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	MemoryCacheStore,
	type SyncResult,
	sha256Hex,
	syncIndex,
} from "@gainratio/browser";
import { describe, expect, it } from "vitest";

/**
 * `edgereco bundle` refuses a store that a shopper's browser wouldn't open, so its limits
 * have to be the library's own. Here the library says where those are.
 */
const PUBLISHER = readFileSync(
	join(
		dirname(fileURLToPath(import.meta.url)),
		"../../../../../backend/src/edgereco/catalog/browser_limits.py",
	),
	"utf8",
);

function limit(name: string): number {
	const number = new RegExp(`${name}: Final\\[int\\] = ([\\d_]+)`).exec(
		PUBLISHER,
	)?.[1];
	return Number(number?.replaceAll("_", ""));
}

const FILES = limit("MAX_FILES");
const PIECES = limit("MAX_DIFFERENT_PIECES");
const FILE_BYTES = limit("MAX_FILE_BYTES");
const STORE_BYTES = limit("MAX_STORE_BYTES");

/** The pieces of a file with this many bytes, none larger than the library accepts. */
function pieces(bytes: number): number[] {
	const largest = 8 * 1024 * 1024;
	const sizes = new Array<number>(Math.floor(bytes / largest)).fill(largest);
	return bytes % largest === 0 ? sizes : [...sizes, bytes % largest];
}

/** Open a signed store of files with pieces of these sizes, without downloading any. */
async function open(
	...files: ReadonlyArray<ReadonlyArray<number>>
): Promise<SyncResult> {
	let made = 0;
	const json = (value: object) =>
		new TextEncoder().encode(JSON.stringify(value));
	const list = json({
		schema_version: 2,
		bundle_id: "shop",
		version: "v1",
		files: files.map((sizes, index) => ({
			path: `file-${index}`,
			size: sizes.reduce((sum, size) => sum + size, 0),
			file_sha256: "0".repeat(64),
			chunks: sizes.map((size) => ({
				hash: (made++).toString(16).padStart(64, "0"),
				size,
			})),
		})),
	});
	const latest = json({
		manifest_hash: await sha256Hex(list),
		version: "v1",
		sequence: 1,
		signature: "00",
	});
	return syncIndex({
		baseUrl: "/shop",
		store: new MemoryCacheStore(),
		fetchBytes: async (url) => (url.endsWith("/latest") ? latest : list),
		verify: async () => {},
		wantedPaths: [],
	});
}

describe("the biggest store that `edgereco bundle` publishes", () => {
	const ones = (count: number) => new Array<number>(count).fill(1);
	const files = (count: number) => new Array<number[]>(count).fill([1]);
	const largestFile = pieces(FILE_BYTES);

	it("opens in the browser", async () => {
		expect(STORE_BYTES).toBe(2 * FILE_BYTES);
		const stores = [files(FILES), [ones(PIECES)], [largestFile, largestFile]];
		for (const store of stores) {
			await expect(open(...store)).resolves.toMatchObject({
				chunksFetched: 0,
			});
		}
	});

	it("is the biggest: one more file, piece or byte, and the browser refuses it", async () => {
		await expect(open(...files(FILES + 1))).rejects.toThrow("file count");
		await expect(open(ones(PIECES + 1))).rejects.toThrow("distinct-chunk cap");
		await expect(open([...largestFile, 1])).rejects.toThrow("file-0 size");
		await expect(open(largestFile, largestFile, [1])).rejects.toThrow(
			"uncompressed cap",
		);
	});
});
