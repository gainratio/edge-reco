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
 * `edgereco bundle` refuses a product list that a shopper's browser wouldn't open, so its
 * limit has to be the library's own. Here the library says where that is.
 */
const PUBLISHER = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../../backend/src/edgereco/catalog/piece_limit.py",
);
const LIMIT = Number(
	/MAX_DIFFERENT_PIECES: Final\[int\] = (\d+)/.exec(
		readFileSync(PUBLISHER, "utf8"),
	)?.[1],
);

/** Open a signed list with `pieces` different pieces, without downloading any of them. */
async function open(pieces: number): Promise<SyncResult> {
	const chunks = Array.from({ length: pieces }, (_, index) => ({
		hash: index.toString(16).padStart(64, "0"),
		size: 1,
	}));
	const json = (value: object) =>
		new TextEncoder().encode(JSON.stringify(value));
	const list = json({
		schema_version: 2,
		bundle_id: "shop",
		version: "v1",
		files: [
			{
				path: "catalogue.sqlite",
				size: pieces,
				file_sha256: "0".repeat(64),
				chunks,
			},
		],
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

describe("the biggest list that `edgereco bundle` publishes", () => {
	it("opens in the browser", async () => {
		await expect(open(LIMIT)).resolves.toMatchObject({ chunksFetched: 0 });
	});

	it("is the biggest: one more piece and the browser refuses it", async () => {
		await expect(open(LIMIT + 1)).rejects.toThrow("distinct-chunk cap");
	});
});
