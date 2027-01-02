// Multi-shard IVF-TurboQuant CatalogueStore over K self-contained SQLite shards.
// Cold boot imports only anchor `shard_00` (`edgereco-catalogue`) into OPFS and
// pre-warms `PREWARM_SHARD_SLOTS` reusable in-memory SQLite Workers; queries route
// via adaptive Voronoi boundary probing (`rankIvfCentroids` up to `DEFAULT_NPROBE = 3`
// within `DEFAULT_NPROBE_MARGIN = 0.14` + shard `0`; all shards where there are no more
// than 3 others) and swap extra shard images in-place via `sqlite3_deserialize` with zero
// Worker respawn or OPFS churn.
// The words step in only when nothing the meaning found holds every word typed: then up to
// `WORD_NPROBE = 2` more shards open, one at a time, where the words point (`rankShardsByWords`).

import { NetworkError } from "../gainratio";
import {
	type CatalogueBrowseOptions,
	CatalogueDb,
	type CatalogueImport,
	type CatalogueStore,
	type CatalogueStoreFactory,
	type CatalogueSwapOptions,
	DEFAULT_LEXICAL_WEIGHTS,
	type HybridRow,
	LEXICAL_RRF_WEIGHT,
	RRF_K,
	type ScoredId,
	SEMANTIC_RRF_WEIGHT,
	type ShardedSqliteInput,
} from "./catalogueDb";
import {
	importCatalogueSqlFromChunks,
	openCatalogueShardSql,
	openCatalogueSql,
	retireLegacyVectorPool,
} from "./catalogueSql";
import type { BrowseResponse, Product, SearchResult } from "./domain";
import { rankIvfCentroids, shardForProductId } from "./ivfRouter";
import type { ScoringWeights } from "./rankingConfig";
import type { SessionProfile } from "./session";
import { knownWords, rankShardsByWords, type ShardWords } from "./shardWords";
import { holdsEveryWord } from "./wordMatch";

/**
 * Adaptive Voronoi boundary probing cap and cosine margin (in addition to
 * anchor shard 0). Measured over all 64 shards (1,000,000 products) on the 31
 * natural golden queries: fixed nprobe=2 hits 82.0% global top-24 recall (with
 * two 0/24 misses), whereas adaptive nprobe=1..3 within cosine margin 0.14
 * reaches 94.2% (0 total misses, min=16.7%) at the same 2.0-shard average cost.
 */
export const DEFAULT_NPROBE = 3;
export const DEFAULT_NPROBE_MARGIN = 0.14;
/**
 * How many shards the words of a search may add. Of 300 products among a million, each
 * searched by its whole name, the product's own shard was open for 75% by meaning alone,
 * 97% with one shard more, 99% with two and 99.7% with three, each of them a download.
 */
export const WORD_NPROBE = 2;
const PREWARM_SHARD_SLOTS = 3;
const MAX_EXTRA_OPEN_SHARDS = 6;
const SHARD_SWAP_TIMEOUT_MS = 30_000;

export type OpenShardDb = (
	shardIndex: number,
	dimension: number,
) => Promise<CatalogueDb>;

const defaultOpenShardDb: OpenShardDb = async (shardIndex, dimension) =>
	shardIndex === 0
		? CatalogueDb.open(
				await openCatalogueSql(),
				dimension,
				DEFAULT_LEXICAL_WEIGHTS,
				{
					openSql: openCatalogueSql,
					importStream: importCatalogueSqlFromChunks,
					forceStreamImport: false,
				},
			)
		: CatalogueDb.open(
				await openCatalogueShardSql(shardIndex),
				dimension,
				DEFAULT_LEXICAL_WEIGHTS,
				{
					openSql: () => openCatalogueShardSql(shardIndex),
					forceStreamImport: false,
				},
			);

function shardRevKey(revisionKey: string, shardIndex: number): string {
	return revisionKey.length > 0 ? `${revisionKey}:s${shardIndex}` : "";
}

/** Join a streamed bundle file into one buffer. */
export async function assembleChunks(
	chunks: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of chunks) {
		parts.push(chunk);
		total += chunk.byteLength;
	}
	if (parts.length === 1) {
		return parts[0] as Uint8Array;
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		combined.set(part, offset);
		offset += part.byteLength;
	}
	return combined;
}

function rankSublist(
	rows: ReadonlyArray<HybridRow>,
	pick: (r: HybridRow) => number | null,
): Map<string, { readonly score: number; readonly rank: number }> {
	const best = new Map<string, number>();
	for (const r of rows) {
		const val = pick(r);
		if (val !== null && val > (best.get(r.id) ?? Number.NEGATIVE_INFINITY)) {
			best.set(r.id, val);
		}
	}
	const sorted = [...best.entries()].sort(
		(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
	);
	return new Map(
		sorted.map(([id, score], idx) => [id, { score, rank: idx + 1 }]),
	);
}

function fuseShardResults(
	lists: ReadonlyArray<ReadonlyArray<HybridRow>>,
): ReadonlyArray<HybridRow> {
	if (lists.length === 1) {
		return lists[0] as ReadonlyArray<HybridRow>;
	}
	const flat = lists.flat();
	const lex = rankSublist(flat, (r) => r.lexicalScore);
	const sem = rankSublist(flat, (r) => r.semanticScore);
	const ids = new Set<string>([...lex.keys(), ...sem.keys()]);
	const fused: HybridRow[] = [...ids].map((id) => {
		const l = lex.get(id);
		const s = sem.get(id);
		return {
			id,
			fused:
				(l !== undefined ? LEXICAL_RRF_WEIGHT / (RRF_K + l.rank) : 0) +
				(s !== undefined ? SEMANTIC_RRF_WEIGHT / (RRF_K + s.rank) : 0),
			lexicalScore: l?.score ?? null,
			lexicalRank: l?.rank ?? null,
			semanticScore: s?.score ?? null,
			semanticRank: s?.rank ?? null,
		};
	});
	return fused.sort((a, b) => b.fused - a.fused || a.id.localeCompare(b.id));
}

export const openShardedCatalogueStore: CatalogueStoreFactory = async ({
	dimension,
}) => {
	await retireLegacyVectorPool();
	return ShardedCatalogueDb.open(dimension);
};

export class ShardedCatalogueDb implements CatalogueStore {
	readonly #shard0: CatalogueDb;
	readonly #dimension: number;
	readonly #openShardDb: OpenShardDb;
	readonly #extra = new Map<number, CatalogueDb>();
	readonly #idleSlots: CatalogueDb[] = [];
	readonly #inflight = new Map<number, Promise<CatalogueDb>>();
	#allocatedSlots = 0;
	#nextSlotId = 1;
	#sharded: ShardedSqliteInput | null = null;
	#revisionKey = "";
	#globalCounts: ReadonlyMap<string, number> | null = null;

	private constructor(
		shard0: CatalogueDb,
		dimension: number,
		openShardDb: OpenShardDb,
	) {
		this.#shard0 = shard0;
		this.#dimension = dimension;
		this.#openShardDb = openShardDb;
	}

	public static async open(
		dimension: number,
		openShardDb: OpenShardDb = defaultOpenShardDb,
	): Promise<ShardedCatalogueDb> {
		return new ShardedCatalogueDb(
			await openShardDb(0, dimension),
			dimension,
			openShardDb,
		);
	}

	public replace(
		revision: CatalogueImport,
		options?: CatalogueSwapOptions,
	): Promise<void> {
		return this.#shard0.replace(revision, options);
	}

	public async activateShardedRevision(
		revisionKey: string,
		expectedCount: number,
		sharded: ShardedSqliteInput,
	): Promise<boolean> {
		const n0 = await this.#shard0.count();
		if (
			n0 <= 0 ||
			!(await this.#shard0.activateRevision(shardRevKey(revisionKey, 0), n0))
		) {
			return false;
		}
		const counts = await this.#shard0.globalCounts();
		if (counts?.get("") !== expectedCount) {
			return false;
		}
		this.#sharded = sharded;
		this.#revisionKey = revisionKey;
		this.#globalCounts = counts;
		await this.#prewarmSlots(sharded.shardCount);
		return true;
	}

	public async importShardedSqlite(
		sharded: ShardedSqliteInput,
		options?: CatalogueSwapOptions,
	): Promise<void> {
		if (sharded.centroids.length !== sharded.shardCount * this.#dimension) {
			throw new RangeError("IVF centroids byte length mismatch");
		}
		this.#recycleExtraShards();
		const rev = options?.revisionKey ?? "";
		await Promise.all([
			this.#shard0.importSqliteFromChunks(sharded.shardChunks(0), {
				...options,
				revisionKey: shardRevKey(rev, 0),
			}),
			this.#prewarmSlots(sharded.shardCount),
		]);
		this.#sharded = sharded;
		this.#revisionKey = rev;
		this.#globalCounts = await this.#shard0.globalCounts();
	}

	public async browseSql(
		options?: CatalogueBrowseOptions,
	): Promise<BrowseResponse> {
		const base = await this.#shard0.browseSql(options);
		const total = this.#globalCounts?.get(options?.category ?? "");
		return total !== undefined ? { ...base, total } : base;
	}

	public candidatePoolSql(
		policy: "popularity" | "freshness" | "affinity_first",
		limit: number,
		profile: SessionProfile,
		weights: ScoringWeights,
	): Promise<SearchResult[]> {
		return this.#shard0.candidatePoolSql(policy, limit, profile, weights);
	}

	public async hybrid(
		query: string,
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<HybridRow>> {
		const shards = this.#probeShards(vector);
		const lists = await Promise.all(
			shards.map((s) =>
				this.#withShardOrOfflineEmpty(s, (db) => db.hybrid(query, vector, k)),
			),
		);
		return fuseShardResults(lists);
	}

	public async findByWords(
		query: string,
		vector: Float32Array,
		k: number,
		found: ReadonlyArray<Product>,
	): Promise<ReadonlyArray<HybridRow>> {
		const sharded = this.#sharded;
		// An ordinary search ends here, without ever asking for the word table.
		if (sharded === null || found.some(holdsEveryWord(query))) return [];
		const table = await sharded.shardWords();
		const words = knownWords(query, table);
		const holdsThem = holdsEveryWord(words.join(" "));
		if (found.some(holdsThem)) return [];
		// One at a time: each is a download, and the first mostly has what was typed.
		for (const shard of this.#shardsByWords(words, table, vector, sharded)) {
			const rows = await this.#withShardOrOfflineEmpty(shard, (db) =>
				db.hybrid(query, vector, k),
			);
			const products = await this.productsByIds(rows.map(({ id }) => id));
			const named = rows.filter(({ id }) => {
				const product = products.get(id);
				return product !== undefined && holdsThem(product);
			});
			if (named.length > 0) return named;
		}
		return [];
	}

	public async vectorSearch(
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<ScoredId>> {
		const lists = await Promise.all(
			this.#probeShards(vector).map((s) =>
				this.#withShardOrOfflineEmpty(s, (db) => db.vectorSearch(vector, k)),
			),
		);
		return lists
			.flat()
			.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
			.slice(0, Math.max(0, k));
	}

	public async nearest(
		id: string,
		k: number,
	): Promise<ReadonlyArray<ScoredId>> {
		const s = shardForProductId(id, this.#sharded?.shardCount ?? 1);
		return (await this.#getShard(s)).nearest(id, k);
	}

	public async productsByIds(
		ids: ReadonlyArray<string>,
	): Promise<ReadonlyMap<string, Product>> {
		const groups = new Map<number, string[]>();
		const totalShards = this.#sharded?.shardCount ?? 1;
		for (const id of ids) {
			const s = shardForProductId(id, totalShards);
			const list = groups.get(s) ?? [];
			list.push(id);
			groups.set(s, list);
		}
		const maps = await Promise.all(
			[...groups.entries()].map(async ([s, group]) =>
				(await this.#getShard(s)).productsByIds(group),
			),
		);
		const out = new Map<string, Product>();
		for (const m of maps) {
			for (const [k, v] of m) out.set(k, v);
		}
		return out;
	}

	public async dispose(): Promise<void> {
		await this.#disposeExtraShards();
		await this.#shard0.dispose();
	}

	/** The best shards for `words` but those the meaning opens. Home, open anyway, takes no place. */
	#shardsByWords(
		words: ReadonlyArray<string>,
		table: ShardWords,
		vector: Float32Array,
		{ centroids, shardCount }: ShardedSqliteInput,
	): ReadonlyArray<number> {
		const nearestFirst = rankIvfCentroids(
			vector,
			centroids,
			this.#dimension,
			shardCount,
		);
		const opened = this.#probeShards(vector);
		const others = nearestFirst.filter((shard) => shard !== 0);
		return rankShardsByWords(words, table, others)
			.slice(0, WORD_NPROBE)
			.filter((shard) => !opened.includes(shard));
	}

	/**
	 * Home and the shards nearest in meaning. A store of a few shards is opened whole: a
	 * product unlike the rest of its shard is far from that shard's center, and out of reach.
	 */
	#probeShards(vector: Float32Array): number[] {
		const sharded = this.#sharded;
		if (sharded === null || vector.every((v) => v === 0)) return [0];
		const { centroids, shardCount } = sharded;
		if (shardCount <= 1 + DEFAULT_NPROBE) return [...Array(shardCount).keys()];
		const top = rankIvfCentroids(
			vector,
			centroids,
			this.#dimension,
			DEFAULT_NPROBE,
			DEFAULT_NPROBE_MARGIN,
		);
		return [...new Set([0, ...top])];
	}

	async #withShardOrOfflineEmpty<T>(
		shardIndex: number,
		run: (db: CatalogueDb) => Promise<ReadonlyArray<T>>,
	): Promise<ReadonlyArray<T>> {
		try {
			return await run(await this.#getShard(shardIndex));
		} catch (error) {
			if (shardIndex > 0 && error instanceof NetworkError) {
				return [];
			}
			throw error;
		}
	}

	async #getShard(shardIndex: number): Promise<CatalogueDb> {
		const sharded = this.#sharded;
		if (shardIndex === 0 || sharded === null) return this.#shard0;
		const cached = this.#extra.get(shardIndex);
		if (cached !== undefined) {
			this.#extra.delete(shardIndex);
			this.#extra.set(shardIndex, cached);
			return cached;
		}
		const existing = this.#inflight.get(shardIndex);
		if (existing !== undefined) return existing;
		const pending = this.#openAndImportExtra(shardIndex, sharded).finally(
			() => {
				this.#inflight.delete(shardIndex);
			},
		);
		this.#inflight.set(shardIndex, pending);
		return pending;
	}

	async #prewarmSlots(shardCount: number): Promise<void> {
		const target = Math.min(Math.max(0, shardCount - 1), PREWARM_SHARD_SLOTS);
		const needed = Math.max(0, target - this.#allocatedSlots);
		if (needed === 0) return;
		this.#allocatedSlots += needed;
		const opened = await Promise.all(
			Array.from({ length: needed }, () =>
				this.#openShardDb(this.#nextSlotId++, this.#dimension),
			),
		);
		this.#idleSlots.push(...opened);
	}

	async #acquireSlot(): Promise<CatalogueDb> {
		const idle = this.#idleSlots.pop();
		if (idle !== undefined) return idle;
		if (this.#allocatedSlots < MAX_EXTRA_OPEN_SHARDS) {
			this.#allocatedSlots += 1;
			return this.#openShardDb(this.#nextSlotId++, this.#dimension);
		}
		if (this.#extra.size > 0) {
			const [oldest, evicted] = this.#extra.entries().next().value as [
				number,
				CatalogueDb,
			];
			this.#extra.delete(oldest);
			return evicted;
		}
		this.#allocatedSlots += 1;
		return this.#openShardDb(this.#nextSlotId++, this.#dimension);
	}

	async #openAndImportExtra(
		shardIndex: number,
		sharded: ShardedSqliteInput,
	): Promise<CatalogueDb> {
		const bytes = await assembleChunks(sharded.shardChunks(shardIndex));
		const db = await this.#acquireSlot();
		try {
			await db.importSqlite(bytes, {
				revisionKey: shardRevKey(this.#revisionKey, shardIndex),
				swapTimeoutMs: SHARD_SWAP_TIMEOUT_MS,
			});
		} catch (error) {
			this.#allocatedSlots = Math.max(0, this.#allocatedSlots - 1);
			await db.dispose();
			throw error;
		}
		while (this.#extra.size >= MAX_EXTRA_OPEN_SHARDS) {
			const [oldest, overflow] = this.#extra.entries().next().value as [
				number,
				CatalogueDb,
			];
			this.#extra.delete(oldest);
			this.#allocatedSlots = Math.max(0, this.#allocatedSlots - 1);
			await overflow.dispose();
		}
		this.#extra.set(shardIndex, db);
		return db;
	}

	#recycleExtraShards(): void {
		for (const db of this.#extra.values()) {
			this.#idleSlots.push(db);
		}
		this.#extra.clear();
	}

	async #disposeExtraShards(): Promise<void> {
		const dbs = [...this.#extra.values(), ...this.#idleSlots];
		this.#extra.clear();
		this.#idleSlots.length = 0;
		this.#allocatedSlots = 0;
		await Promise.all(dbs.map((db) => db.dispose()));
	}
}
