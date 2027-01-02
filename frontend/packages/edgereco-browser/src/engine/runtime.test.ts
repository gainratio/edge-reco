import { zstdCompressSync } from "node:zlib";
import {
	type FetchBytes,
	type IndexManifest,
	IntegrityError,
	MAX_DECOMPRESSED_CHUNK_BYTES,
	MemoryCacheStore,
	materializeFile,
	NetworkError,
	type SyncResult,
	sha256Hex,
	syncIndex,
	type VersionPointer,
} from "@gainratio/browser";
import { describe, expect, it, vi } from "vitest";
import {
	type CatalogueStore,
	type CatalogueStoreOptions,
	openCatalogueStore,
} from "./catalogueDb";
import type { Embedder } from "./embedder";
import { catalogFetch } from "./fixtures";
import {
	type EnginePort,
	EngineRuntime,
	type RuntimeConfig,
	streamBundleSqliteChunks,
} from "./runtime";
import { assembleChunks } from "./shardedCatalogueDb";

const config: RuntimeConfig = {
	bundleBaseUrl: "https://edge.example/bundle",
	pubkeyUrl: "https://edge.example/public.key",
};

type DisposableEngine = EnginePort & { terminated: boolean; terminate(): void };
type DisposableEmbedder = Embedder & { disposed: boolean; dispose(): void };

function enginePort(
	options: {
		sync?: EnginePort["sync"];
		readFile?: EnginePort["readFile"];
	} = {},
): DisposableEngine {
	return {
		terminated: false,
		terminate() {
			this.terminated = true;
		},
		sync:
			options.sync ??
			(async () =>
				({
					version: "1",
					manifestHash: "a".repeat(64),
					chunksFetched: 0,
					chunksReused: 0,
					bytesFetched: 0,
				}) satisfies SyncResult),
		readFile:
			options.readFile ??
			(async (path: string) => {
				if (path === "ranking_config.json" || path === "cooccurrence.json") {
					throw new Error(`file ${path} not in manifest`);
				}
				return new Uint8Array();
			}),
	};
}

function rejectingEmbedder(error: Error): DisposableEmbedder {
	return {
		disposed: false,
		dispose() {
			this.disposed = true;
		},
		embed: vi.fn(() => Promise.reject(error)),
	};
}

async function syncedEnginePort(): Promise<DisposableEngine> {
	const store = new MemoryCacheStore();
	const { fetchBytes } = catalogFetch();
	const result = await syncIndex({
		baseUrl: "/cat",
		store,
		fetchBytes,
		verify: () => Promise.resolve(),
	});
	const manifest = JSON.parse(
		new TextDecoder().decode(await store.getManifest(result.manifestHash)),
	) as IndexManifest;
	return enginePort({
		readFile: (path) => materializeFile(store, manifest, path),
	});
}

/** A sync port that runs the library's own sync, so it refuses what the real one refuses. */
function syncingPort(
	fetchBytes: FetchBytes,
): DisposableEngine & { readonly asked: ReadonlyArray<string>[] } {
	const store = new MemoryCacheStore();
	const asked: ReadonlyArray<string>[] = [];
	let manifest: IndexManifest | undefined;
	const port = enginePort({
		sync: async (_base, _key, _id, _channel, options) => {
			const wantedPaths = options?.wantedPaths ?? [];
			asked.push(wantedPaths);
			const result = await syncIndex({
				baseUrl: "/cat",
				store,
				fetchBytes,
				verify: () => Promise.resolve(),
				sleep: () => Promise.resolve(),
				wantedPaths,
			});
			manifest = readJson(await store.getManifest(result.manifestHash));
			return result;
		},
		readFile: (path) => {
			if (manifest === undefined) throw new Error("read before sync");
			return materializeFile(store, manifest, path);
		},
	});
	return { ...port, asked };
}

const readJson = <T>(bytes: Uint8Array): T =>
	JSON.parse(new TextDecoder().decode(bytes)) as T;

const jsonBytes = (value: unknown): Uint8Array =>
	new TextEncoder().encode(JSON.stringify(value));

const GROUPS_FILE = "ivf_centroids.f32";

/** The same signed list with a groups file in it, as the 64-group demo list has one. */
async function withGroupsFile(
	fetchBytes: FetchBytes,
	deliver: (packed: Uint8Array) => Promise<Uint8Array>,
): Promise<FetchBytes> {
	const groups = new Uint8Array(new Float32Array([0.5]).buffer);
	const hash = await sha256Hex(groups);
	const latest = readJson<VersionPointer>(await fetchBytes("/cat/latest"));
	const manifest = readJson<IndexManifest>(
		await fetchBytes(`/cat/manifest/${latest.manifest_hash}`),
	);
	const size = groups.byteLength;
	const entry = { path: GROUPS_FILE, size, file_sha256: hash };
	const listed = jsonBytes({
		...manifest,
		files: [...manifest.files, { ...entry, chunks: [{ hash, size }] }],
	});
	const manifestHash = await sha256Hex(listed);
	return async (url, options) => {
		if (url.endsWith("/latest")) {
			return jsonBytes({ ...latest, manifest_hash: manifestHash });
		}
		if (url.endsWith(`/manifest/${manifestHash}`)) return listed;
		if (url.endsWith(`/chunk/${hash}`)) {
			return deliver(new Uint8Array(zstdCompressSync(groups)));
		}
		return fetchBytes(url, options);
	};
}

describe("EngineRuntime over a list with and without groups", () => {
	const shopConfig = { ...config, bundleBaseUrl: "/cat", deferEmbedder: true };

	function runtimeOver(port: EnginePort, fetchBytes: FetchBytes) {
		return new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => rejectingEmbedder(new Error("must not warm")),
			fetchBytes,
		});
	}

	// The test list is what `edgereco bundle` makes: one file, no groups. The store once
	// asked every list for the demo's groups file, so no shop could open its own list.
	it("opens a list that has no groups file, and its updates", async () => {
		const { fetchBytes } = catalogFetch();
		const port = syncingPort(fetchBytes);
		const runtime = runtimeOver(port, fetchBytes);

		const engine = await runtime.bootstrap(shopConfig);

		expect(engine.ntotal).toBeGreaterThan(0);
		expect(port.asked.at(-1)).not.toContain(GROUPS_FILE);
		await expect(runtime.syncUpdate(shopConfig)).resolves.toBeNull();
		await runtime.dispose();
	});

	it("asks a list with groups only once", async () => {
		const fetchBytes = await withGroupsFile(
			catalogFetch().fetchBytes,
			async (packed) => packed,
		);
		const port = syncingPort(fetchBytes);
		const runtime = runtimeOver(port, fetchBytes);

		await runtime.bootstrap(shopConfig);

		expect(port.asked).toHaveLength(1);
		expect(port.asked[0]).toContain(GROUPS_FILE);
		await runtime.dispose();
	});

	it("fails when a groups file is listed but can't be fetched", async () => {
		const fetchBytes = await withGroupsFile(catalogFetch().fetchBytes, () =>
			Promise.reject(new NetworkError("404 for the groups file")),
		);
		const port = syncingPort(fetchBytes);

		await expect(
			runtimeOver(port, fetchBytes).bootstrap(shopConfig),
		).rejects.toThrow("404 for the groups file");
		expect(port.asked).toHaveLength(1);
	});

	it("fails when the list says it has groups but has no groups file", async () => {
		const { fetchBytes } = catalogFetch();
		const port = syncingPort(fetchBytes);
		const readFile = port.readFile;
		port.readFile = async (path) => {
			const bytes = await readFile(path);
			return path === "catalog_meta.json"
				? jsonBytes({ ...readJson<object>(bytes), ivf_shards: 64 })
				: bytes;
		};

		await expect(
			runtimeOver(port, fetchBytes).bootstrap(shopConfig),
		).rejects.toThrow(`file ${GROUPS_FILE} not in manifest`);
	});
});

describe("EngineRuntime resource lifecycle", () => {
	it("terminates the sync worker when bundle sync fails", async () => {
		const engine = enginePort({
			sync: () => Promise.reject(new Error("origin unavailable")),
		});
		const runtime = new EngineRuntime({
			spawnEngine: () => engine,
			makeEmbedder: () => {
				throw new Error("embedder should not be created");
			},
		});

		await expect(runtime.bootstrap(config)).rejects.toThrow(
			"origin unavailable",
		);
		expect(engine.terminated).toBe(true);
	});

	it("skips the eager model warmup when deferEmbedder is set", async () => {
		const engine = await syncedEnginePort();
		const embedder = rejectingEmbedder(new Error("must not warm"));
		const runtime = new EngineRuntime({
			spawnEngine: () => engine,
			makeEmbedder: () => embedder,
		});

		await runtime.bootstrap({ ...config, deferEmbedder: true });
		expect(embedder.embed).not.toHaveBeenCalled();
	});

	it("disposes both workers when model warmup times out", async () => {
		const engine = enginePort();
		const embedder = rejectingEmbedder(new Error("embed timeout"));
		const runtime = new EngineRuntime({
			spawnEngine: () => engine,
			makeEmbedder: () => {
				expect(engine.terminated).toBe(true);
				return embedder;
			},
		});

		await expect(runtime.bootstrap(config)).rejects.toThrow("embed timeout");
		expect(engine.terminated).toBe(true);
		expect(embedder.disposed).toBe(true);
	});

	it("starts a fresh worker pair after a failed bootstrap retry", async () => {
		const firstEngine = enginePort();
		const secondEngine = enginePort();
		const firstEmbedder = rejectingEmbedder(new Error("first boot failed"));
		const secondEmbedder = rejectingEmbedder(new Error("second boot failed"));
		const engines = [firstEngine, secondEngine];
		const embedders = [firstEmbedder, secondEmbedder];
		const runtime = new EngineRuntime({
			spawnEngine: () => engines.shift() ?? secondEngine,
			makeEmbedder: () => embedders.shift() ?? secondEmbedder,
		});

		await expect(runtime.bootstrap(config)).rejects.toThrow(
			"first boot failed",
		);
		await expect(runtime.bootstrap(config)).rejects.toThrow(
			"second boot failed",
		);
		expect(firstEngine.terminated).toBe(true);
		expect(firstEmbedder.disposed).toBe(true);
		expect(secondEngine.terminated).toBe(true);
		expect(secondEmbedder.disposed).toBe(true);
	});

	it("disposes active workers and invalidates an in-flight bootstrap", async () => {
		const engine = enginePort();
		let resolveWarmup: ((vector: Float32Array) => void) | undefined;
		const embedder: DisposableEmbedder = {
			disposed: false,
			dispose() {
				this.disposed = true;
			},
			embed: () =>
				new Promise<Float32Array>((resolve) => {
					resolveWarmup = resolve;
				}),
		};
		const runtime = new EngineRuntime({
			spawnEngine: () => engine,
			makeEmbedder: () => embedder,
		});

		const pending = runtime.bootstrap(config);
		await vi.waitFor(() => expect(resolveWarmup).toBeTypeOf("function"));
		await runtime.dispose();
		expect(engine.terminated).toBe(true);
		expect(embedder.disposed).toBe(true);
		resolveWarmup?.(new Float32Array(384));
		await expect(pending).rejects.toThrow("disposed during bootstrap");
	});

	it("disposes a vector index that finishes opening after runtime disposal", async () => {
		const engine = await syncedEnginePort();
		const embedder: DisposableEmbedder = {
			disposed: false,
			dispose() {
				this.disposed = true;
			},
			embed: () => Promise.resolve(new Float32Array(384)),
		};
		let resolveIndex:
			| ((store: CatalogueStore | PromiseLike<CatalogueStore>) => void)
			| undefined;
		let store: CatalogueStore | undefined;
		const runtime = new EngineRuntime({
			spawnEngine: () => engine,
			makeEmbedder: () => embedder,
			makeCatalogue: (options: CatalogueStoreOptions) =>
				new Promise<CatalogueStore>((resolve) => {
					void openCatalogueStore(options).then((opened) => {
						store = opened;
						resolveIndex = resolve;
					});
				}),
		});

		const pending = runtime.bootstrap(config);
		await vi.waitFor(() => expect(resolveIndex).toBeTypeOf("function"));
		await runtime.dispose();
		const dispose = vi.spyOn(store as CatalogueStore, "dispose");
		resolveIndex?.(store as CatalogueStore);

		await expect(pending).rejects.toThrow("disposed during bootstrap");
		expect(dispose).toHaveBeenCalledOnce();
	});
});

describe("EngineRuntime.clearBundleCache — explicit user recovery only", () => {
	function clearablePort(clear: () => Promise<void>): DisposableEngine & {
		clear: () => Promise<void>;
	} {
		return { ...enginePort(), clear };
	}

	it("clears the durable bundle cache through a dedicated, released sync worker", async () => {
		const clear = vi.fn(() => Promise.resolve());
		const port = clearablePort(clear);
		const deleteFloorDatabase = vi.fn(() => {
			// The floor database is deleted only AFTER the library clear ran under
			// the Web Lock and its worker let go of the connection.
			expect(clear).toHaveBeenCalledOnce();
			expect(port.terminated).toBe(true);
			return Promise.resolve();
		});
		const runtime = new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => {
				throw new Error("clearing must never load the model");
			},
			deleteFloorDatabase,
		});

		await runtime.clearBundleCache();

		expect(clear).toHaveBeenCalledOnce();
		expect(port.terminated).toBe(true);
		expect(deleteFloorDatabase).toHaveBeenCalledOnce();
	});

	it("fails the clear when the floor database cannot be deleted", async () => {
		const runtime = new EngineRuntime({
			spawnEngine: () => clearablePort(() => Promise.resolve()),
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
			deleteFloorDatabase: () =>
				Promise.reject(new Error("still open in another tab")),
		});

		await expect(runtime.clearBundleCache()).rejects.toThrow(
			"still open in another tab",
		);
	});

	it("does not delete the floor database when the library clear itself failed", async () => {
		const deleteFloorDatabase = vi.fn(() => Promise.resolve());
		const runtime = new EngineRuntime({
			spawnEngine: () =>
				clearablePort(() => Promise.reject(new Error("lock timeout"))),
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
			deleteFloorDatabase,
		});

		await expect(runtime.clearBundleCache()).rejects.toThrow("lock timeout");
		expect(deleteFloorDatabase).not.toHaveBeenCalled();
	});

	it("tears down the failed boot's workers before the clearing worker starts", async () => {
		const failing = clearablePort(() => Promise.resolve());
		const embedder = rejectingEmbedder(new Error("model failed"));
		const clearing = clearablePort(() => Promise.resolve());
		const ports = [failing, clearing];
		const runtime = new EngineRuntime({
			spawnEngine: () => {
				const next = ports.shift() ?? clearing;
				if (next === clearing) {
					// The old sync worker has released its Web Lock + OPFS handles
					// and the embedder is gone before a new worker touches the cache.
					expect(failing.terminated).toBe(true);
					expect(embedder.disposed).toBe(true);
				}
				return next;
			},
			makeEmbedder: () => embedder,
			deleteFloorDatabase: () => Promise.resolve(),
		});

		await expect(runtime.bootstrap(config)).rejects.toThrow("model failed");
		await runtime.clearBundleCache();
		expect(clearing.terminated).toBe(true);
	});

	it("still releases the worker and surfaces the failure when the clear fails", async () => {
		const port = clearablePort(() =>
			Promise.reject(new Error("timed out acquiring OPFS mutation lock")),
		);
		const runtime = new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
		});

		await expect(runtime.clearBundleCache()).rejects.toThrow(
			"timed out acquiring OPFS mutation lock",
		);
		expect(port.terminated).toBe(true);
	});

	it("refuses a port that cannot clear rather than silently doing nothing", async () => {
		const port = enginePort();
		const runtime = new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
		});

		await expect(runtime.clearBundleCache()).rejects.toThrow(/cannot clear/u);
		expect(port.terminated).toBe(true);
	});

	it("refuses to clear while a bootstrap is in flight (it would race the live sync)", async () => {
		let releaseSync: (() => void) | undefined;
		const clear = vi.fn(() => Promise.resolve());
		const booting = clearablePort(clear);
		booting.sync = () =>
			new Promise<SyncResult>((_resolve, reject) => {
				releaseSync = () => reject(new Error("aborted"));
			});
		const runtime = new EngineRuntime({
			spawnEngine: () => booting,
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
		});

		const pending = runtime.bootstrap(config);
		await vi.waitFor(() => expect(releaseSync).toBeTypeOf("function"));
		await expect(runtime.clearBundleCache()).rejects.toThrow(
			/booting or running/u,
		);
		expect(clear).not.toHaveBeenCalled();
		releaseSync?.();
		await expect(pending).rejects.toThrow("aborted");
	});

	it("lets a bootstrap run again after a failed boot and an explicit clear", async () => {
		const clear = vi.fn(() => Promise.resolve());
		const failing = clearablePort(clear);
		failing.sync = () => Promise.reject(new Error("RollbackError"));
		const clearing = clearablePort(clear);
		const retry = clearablePort(clear);
		retry.sync = () => Promise.reject(new Error("second attempt reached"));
		const ports = [failing, clearing, retry];
		const runtime = new EngineRuntime({
			spawnEngine: () => ports.shift() ?? retry,
			makeEmbedder: () => rejectingEmbedder(new Error("unused")),
			deleteFloorDatabase: () => Promise.resolve(),
		});

		await expect(runtime.bootstrap(config)).rejects.toThrow("RollbackError");
		await runtime.clearBundleCache();
		await expect(runtime.bootstrap(config)).rejects.toThrow(
			"second attempt reached",
		);
		expect(clear).toHaveBeenCalledOnce();
		expect(clearing.terminated).toBe(true);
	});

	it("skips materializing catalogue.sqlite on a warm OPFS reload when activateRevision succeeds", async () => {
		const metaBytes = new TextEncoder().encode(
			JSON.stringify({
				catalog_id: "amazon-demo",
				version: "v1",
				embedding_dim: 4,
				embedding_count: 100,
			}),
		);
		const readSqlite = vi.fn();
		const port = enginePort({
			readFile: async (path: string) => {
				if (path === "catalog_meta.json") {
					return metaBytes;
				}
				if (path === "catalogue.sqlite") {
					readSqlite();
					return new Uint8Array([1, 2, 3]);
				}
				throw new Error(`file ${path} not in manifest`);
			},
		});
		const store = await openCatalogueStore({ dimension: 4 });
		store.activateRevision = vi.fn(async () => true);
		const runtime = new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => ({
				embed: async () => new Float32Array([1, 0, 0, 0]),
			}),
			makeCatalogue: async () => store,
		});
		const engine = await runtime.bootstrap(config);
		expect(engine.ntotal).toBe(100);
		expect(store.activateRevision).toHaveBeenCalledWith("a".repeat(64), 100);
		expect(readSqlite).not.toHaveBeenCalled();
		await runtime.dispose();
	});

	it("streams verified catalogue.sqlite chunks one by one without calling readFile('catalogue.sqlite') or allocating a full-file buffer", async () => {
		const { fetchBytes } = catalogFetch();
		const port = syncingPort(fetchBytes);
		const readFile = vi.spyOn(port, "readFile");

		const chunkSizes: number[] = [];
		const realCatalogue = await openCatalogueStore({ dimension: 384 });
		const origImportChunks =
			realCatalogue.importSqliteFromChunks?.bind(realCatalogue);
		realCatalogue.importSqliteFromChunks = async (chunks, opts) => {
			async function* observe() {
				for await (const chunk of chunks) {
					chunkSizes.push(chunk.byteLength);
					yield chunk;
				}
			}
			await origImportChunks?.(observe(), opts);
		};

		const runtime = new EngineRuntime({
			spawnEngine: () => port,
			makeEmbedder: () => ({
				embed: async () => new Float32Array(384),
			}),
			makeCatalogue: async () => realCatalogue,
			fetchBytes,
		});

		const engine = await runtime.bootstrap({
			...config,
			bundleBaseUrl: "/cat",
			deferEmbedder: true,
		});
		expect(engine.ntotal).toBeGreaterThan(0);
		expect(readFile).not.toHaveBeenCalledWith("catalogue.sqlite");
		expect(port.asked.at(-1)).toEqual([
			"catalog_meta.json",
			"ranking_config.json",
			"ranking_receipt.json",
			"cooccurrence.json",
		]);
		expect(chunkSizes.length).toBeGreaterThan(1);
		const totalSqliteBytes = chunkSizes.reduce((acc, n) => acc + n, 0);
		expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(
			MAX_DECOMPRESSED_CHUNK_BYTES,
		);
		expect(Math.max(...chunkSizes)).toBeLessThan(totalSqliteBytes);
		await runtime.dispose();
	});

	it("retries transient NetworkError on chunk fetch and fails closed on tampered manifest or chunk in streamBundleSqliteChunks", async () => {
		const store = new MemoryCacheStore();
		const { fetchBytes } = catalogFetch();
		const synced = await syncIndex({
			baseUrl: "/cat",
			store,
			fetchBytes,
			verify: () => Promise.resolve(),
		});

		let flakyCalls = 0;
		const flakyFetch = async (url: string): Promise<Uint8Array> => {
			if (url.includes("/chunk/") && flakyCalls === 0) {
				flakyCalls += 1;
				throw new NetworkError("transient 502");
			}
			return fetchBytes(url);
		};
		let totalBytes = 0;
		for await (const chunk of streamBundleSqliteChunks({
			baseUrl: "/cat",
			manifestHash: synced.manifestHash,
			fetchBytes: flakyFetch,
		})) {
			totalBytes += chunk.byteLength;
		}
		expect(flakyCalls).toBe(1);
		expect(totalBytes).toBeGreaterThan(0);

		await expect(async () => {
			for await (const _ of streamBundleSqliteChunks({
				baseUrl: "/cat",
				manifestHash: "not-a-hex-hash",
				fetchBytes,
			})) {
				// unreachable
			}
		}).rejects.toBeInstanceOf(IntegrityError);

		await expect(async () => {
			for await (const _ of streamBundleSqliteChunks({
				baseUrl: "/cat",
				manifestHash: "b".repeat(64),
				fetchBytes: async () => new TextEncoder().encode("{}"),
			})) {
				// unreachable
			}
		}).rejects.toBeInstanceOf(IntegrityError);

		await expect(async () => {
			for await (const _ of streamBundleSqliteChunks({
				baseUrl: "/cat",
				manifestHash: synced.manifestHash,
				fetchBytes: async (url: string) => {
					const bytes = await fetchBytes(url);
					if (url.includes("/chunk/")) {
						const corrupted = bytes.slice();
						const last = corrupted.length - 1;
						corrupted[last] = (corrupted[last] ?? 0) ^ 0xff;
						return corrupted;
					}
					return bytes;
				},
			})) {
				// unreachable
			}
		}).rejects.toThrow();
	});
});

describe("a file that reaches the browser damaged", () => {
	const DAMAGE: ReadonlyArray<
		readonly [string, (bytes: Uint8Array) => Uint8Array]
	> = [
		["one changed byte", (bytes) => bytes.with(-1, (bytes.at(-1) ?? 0) ^ 1)],
		["cut short", (bytes) => bytes.subarray(0, bytes.length >> 1)],
	];

	/** Read `catalogue.sqlite` through a transport, and which cache each request allowed. */
	async function read(transport: FetchBytes): Promise<{
		readonly bytes: () => Promise<Uint8Array>;
		readonly published: Uint8Array;
		readonly asked: ReadonlyArray<string>;
	}> {
		const store = new MemoryCacheStore();
		const { manifestHash } = await syncIndex({
			baseUrl: "/cat",
			store,
			fetchBytes: catalogFetch().fetchBytes,
			verify: () => Promise.resolve(),
		});
		const manifest = JSON.parse(
			new TextDecoder().decode(await store.getManifest(manifestHash)),
		) as IndexManifest;
		const asked: string[] = [];
		const pieces = streamBundleSqliteChunks({
			baseUrl: "/cat",
			manifestHash,
			fetchBytes: (url, options) => {
				asked.push(`${options?.cache ?? "default"} ${url}`);
				return transport(url, options);
			},
		});
		return {
			bytes: () => assembleChunks(pieces),
			published: await materializeFile(store, manifest, "catalogue.sqlite"),
			asked,
		};
	}

	it.each(DAMAGE)(
		"is fetched again past the browser's cache, which keeps the bad copy for a year: %s",
		async (_, damage) => {
			const { fetchBytes } = catalogFetch();
			const { bytes, published } = await read(async (url, options) =>
				options?.cache === "reload"
					? fetchBytes(url)
					: damage(await fetchBytes(url)),
			);
			expect(Buffer.compare(await bytes(), published)).toBe(0);
		},
	);

	it.each(DAMAGE)(
		"is never used when it stays wrong: %s",
		async (_, damage) => {
			const { fetchBytes } = catalogFetch();
			const { bytes, asked } = await read(async (url) =>
				url.includes("/chunk/")
					? damage(await fetchBytes(url))
					: fetchBytes(url),
			);
			await expect(bytes()).rejects.toBeInstanceOf(IntegrityError);
			const [first] = asked.filter((request) => request.includes("/chunk/"));
			const url = first?.split(" ")[1] ?? "";
			expect(asked.filter((request) => request.endsWith(url))).toEqual([
				`default ${url}`,
				`reload ${url}`,
			]);
		},
	);
});
