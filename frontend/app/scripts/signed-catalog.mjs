// Read a signed catalog from disk the way a browser does: latest -> manifest -> zstd
// chunks, with every file checked against its signed sha256.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";

const DATABASE = /^(?:catalogue|shards\/shard_\d+)\.sqlite$/u;

/** What the manifest says about every file, by path. */
export function readManifest(catalogDir) {
	const latest = JSON.parse(readFileSync(join(catalogDir, "latest"), "utf8"));
	const raw = readFileSync(join(catalogDir, "manifest", latest.manifest_hash));
	return new Map(
		JSON.parse(raw.toString("utf8")).files.map((f) => [f.path, f]),
	);
}

/** One file, put together from its chunks. */
export function readSigned(catalogDir, entry) {
	const parts = entry.chunks.map((c) =>
		zstdDecompressSync(readFileSync(join(catalogDir, "chunk", c.hash))),
	);
	const blob = Buffer.concat(parts);
	const digest = createHash("sha256").update(blob).digest("hex");
	if (digest !== entry.file_sha256) {
		throw new Error(`${entry.path} failed its sha256 check`);
	}
	return blob;
}

/** The catalog's shards in order, or the one database of a catalog without shards. */
export function databasesIn(manifest) {
	return [...manifest.values()]
		.filter(({ path }) => DATABASE.test(path))
		.sort((a, b) => a.path.localeCompare(b.path));
}

/** The rows that `sql` finds in one of those databases. */
export function queryDatabase(catalogDir, entry, sql) {
	const folder = mkdtempSync(join(tmpdir(), "edgereco-catalog-"));
	try {
		const path = join(folder, "catalog.sqlite");
		writeFileSync(path, readSigned(catalogDir, entry));
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare(sql).all();
		} finally {
			db.close();
		}
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
