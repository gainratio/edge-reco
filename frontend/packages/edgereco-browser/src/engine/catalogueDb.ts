// The on-device catalogue database: products, keyword search and vector search
// in ONE SQLite database, queried with SQL instead of hand-written search code.
//
//   products        one row per product, rowid = the bundle's row (state.json
//                   faiss_ids order), plus its float32 embedding as a BLOB.
//   products_fts    an FTS5 external-content index over products (title,
//                   category, tags, brand). Keyword ranking is FTS5's built-in
//                   bm25() with per-column weights. The unicode61 tokenizer
//                   folds case and diacritics and splits on punctuation, but
//                   keeps '-' and the apostrophe inside a token: a slug tag like
//                   "adults'-paint-by-number-kits" stays ONE token, as it was
//                   under the old whitespace split,
//                   so a natural-language query cannot hit the taxonomy through
//                   it (see __fixtures__/relevanceGoldenSet.ts).
//   vectors         sqlite-vector's vector_full_scan over products.embedding
//                   (exact cosine).
//   fusion          reciprocal-rank fusion of both lists, as one SQL CTE that
//                   also returns every input to the fused score (ranks and raw
//                   scores), so a ranking stays explainable.
//
// FTS5 fixes BM25's k1=1.2 and b=0.75 (https://sqlite.org/fts5.html); only the
// column weights are tunable. Ties break by bundle row, as before.
//
// This module only speaks SQL. The database itself (Worker, OPFS pool, owner
// lock, memory fallback) comes from @gainratio/browser through catalogueSql.ts.

import {
	type CatalogueSql,
	importCatalogueSqlFromChunks,
	openCatalogueSql,
	retireLegacyVectorPool,
	type SqlBind,
	type SqlRow,
	type SqlStorage,
} from "./catalogueSql";
import type { BrowseResponse, Product, SearchResult } from "./domain";
import { decodeTurboQuantRow } from "./ivfRouter";
import type { ScoringWeights } from "./rankingConfig";
import type { SessionProfile } from "./session";
import type { ShardWords } from "./shardWords";

/** Default gate timeout (ms) while an atomic catalogue swap is in flight. */
export const DEFAULT_SWAP_TIMEOUT_MS = 150;

/** Default gate timeout (ms) while streaming a multi-MB SQLite image to OPFS. */
const DEFAULT_STREAM_SWAP_TIMEOUT_MS = 60_000;

export interface CatalogueSwapOptions {
	/**
	 * Maximum time in milliseconds a concurrent query may wait behind an active
	 * catalogue swap before rejecting with {@link SqlSwapTimeoutError}.
	 * Default 150 ms.
	 */
	readonly swapTimeoutMs?: number;
	/**
	 * Optional bundle revision identity (`catalog_id:version:embedding_count`)
	 * persisted in SQLite so warm reloads over OPFS can activate the existing
	 * database in place without re-reading or re-importing `catalogue.sqlite`.
	 */
	readonly revisionKey?: string;
}

/**
 * Thrown when a concurrent query waits longer than `swapTimeoutMs` behind an
 * active catalogue hot-swap ({@link CatalogueDb.replace} or {@link CatalogueDb.importSqlite}).
 */
export class SqlSwapTimeoutError extends Error {
	public readonly code = "sql.swap_timeout" as const;
	public readonly timeoutMs: number;

	public constructor(
		timeoutMs: number = DEFAULT_SWAP_TIMEOUT_MS,
		message = `SQL database swap exceeded ${timeoutMs}ms gate timeout`,
	) {
		super(message);
		this.name = "SqlSwapTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

/** The product fields the catalogue database stores and indexes. */
export interface CatalogueProduct {
	readonly id: string;
	readonly title: string;
	readonly category: string;
	readonly tags: ReadonlyArray<string>;
	readonly brand: string;
	readonly description?: string;
	readonly subcategories?: ReadonlyArray<string>;
	readonly price?: number | null;
	readonly currency?: string;
	readonly popularity_score?: number;
	readonly freshness_score?: number;
	readonly image_url?: string;
	readonly url?: string;
	readonly attributes?: Readonly<Record<string, string>>;
}

/** One verified catalogue revision, in bundle row order. */
export interface CatalogueImport {
	/** products[i] is bundle row i; its vector is vectors[i*dim .. (i+1)*dim). */
	readonly products: ReadonlyArray<CatalogueProduct>;
	readonly vectors: Float32Array;
}

/** Options for SQL-backed catalogue browse queries. */
export interface CatalogueBrowseOptions {
	readonly category?: string;
	readonly limit?: number;
	readonly offset?: number;
}

/** A ranked id with its score (bm25 relevance, cosine, or fused RRF). */
export interface ScoredId {
	readonly id: string;
	readonly score: number;
}

/**
 * One fused hybrid result with every input to its score. `lexicalRank` and
 * `semanticRank` are 1-based; null means that retriever did not return it.
 */
export interface HybridRow {
	readonly id: string;
	readonly fused: number;
	readonly lexicalScore: number | null;
	readonly lexicalRank: number | null;
	readonly semanticScore: number | null;
	readonly semanticRank: number | null;
}

/** bm25() column weights, in products_fts column order. */
export interface LexicalWeights {
	readonly title: number;
	readonly category: number;
	readonly tags: number;
	readonly brand: number;
}

/** Equal weights: every indexed field counts the same, like the old single-bag BM25. */
export const DEFAULT_LEXICAL_WEIGHTS: LexicalWeights = Object.freeze({
	title: 1,
	category: 1,
	tags: 1,
	brand: 1,
});

/** The standard RRF constant (Cormack et al. 2009), unchanged from the JS port. */
export const RRF_K = 60;

/**
 * Semantic-weighted RRF weights. FTS5 OR matching can surface single-word
 * lexical coincidences ("purple" -> yoga mats, "door" -> car covers) that
 * otherwise tie top-rank dense hits at 1:1. Weighting semantic 2:1 over
 * lexical keeps exact multi-term + vector agreement at rank 1 (3/(k+r)) while
 * ensuring strong dense matches (2/(k+r)) outrank single-word BM25 noise (1/(k+r)).
 */
export const LEXICAL_RRF_WEIGHT = 1;
export const SEMANTIC_RRF_WEIGHT = 2;

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS products(
		rowid INTEGER PRIMARY KEY,
		id TEXT NOT NULL UNIQUE,
		title TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		category TEXT NOT NULL,
		tags TEXT NOT NULL,
		tags_json TEXT NOT NULL DEFAULT '[]',
		brand TEXT NOT NULL,
		price REAL NOT NULL DEFAULT 0,
		popularity_score REAL NOT NULL DEFAULT 0,
		freshness_score REAL NOT NULL DEFAULT 0,
		image_url TEXT NOT NULL DEFAULT '',
		embedding BLOB NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_products_category_rowid
		ON products(category, rowid);
	CREATE INDEX IF NOT EXISTS idx_products_popularity
		ON products(popularity_score DESC, rowid ASC);
	CREATE INDEX IF NOT EXISTS idx_products_freshness
		ON products(freshness_score DESC, rowid ASC);
	CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
		title, category, tags, brand,
		content = 'products', content_rowid = 'rowid',
		tokenize = "unicode61 remove_diacritics 2 tokenchars '-'''"
	);
	CREATE TABLE IF NOT EXISTS _sqliteai_vector (
		tblname TEXT,
		colname TEXT,
		key TEXT,
		value ANY,
		PRIMARY KEY(tblname, colname, key)
	);
`;

const PRODUCT_COLUMNS = `
	id, title, description, category, tags_json, brand,
	price, popularity_score, freshness_score, image_url
`;

const BROWSE_ROWS_SQL = `
	SELECT ${PRODUCT_COLUMNS}
	FROM products
	WHERE (?1 IS NULL OR category = ?1)
	ORDER BY rowid ASC
	LIMIT ?2 OFFSET ?3
`;

const POPULARITY_POOL_SQL = `
	SELECT ${PRODUCT_COLUMNS}
	FROM products
	ORDER BY popularity_score DESC, rowid ASC
	LIMIT ?1
`;

const FRESHNESS_POOL_SQL = `
	SELECT ${PRODUCT_COLUMNS}
	FROM products
	ORDER BY freshness_score DESC, rowid ASC
	LIMIT ?1
`;

const BROWSE_TOTAL_SQL = `
	SELECT count(*) AS total
	FROM products
	WHERE (?1 IS NULL OR category = ?1)
`;

const BROWSE_CATEGORIES_SQL = `
	SELECT DISTINCT category
	FROM products
	WHERE category <> ''
	ORDER BY category ASC
`;

/** Minimum catalogue row count before building a 2-bit TurboQuant index. */
const MIN_TURBOQUANT_ROWS = 256;

/** Maximum recently-hydrated products kept in memory to avoid a second Worker round-trip after hybrid/nearest/vectorSearch. */
const MAX_RECENT_PRODUCTS = 512;

const FULL_SCAN_PREFIX = "vector_full_scan('products', 'embedding'";
const QUANTIZE_SCAN_PREFIX = "vector_quantize_scan('products', 'embedding'";

const HYBRID_SQL = `
	WITH lexical AS (
		SELECT rowid, -bm25(products_fts, ?1, ?2, ?3, ?4) AS score
		FROM products_fts WHERE products_fts MATCH ?5
		ORDER BY bm25(products_fts, ?1, ?2, ?3, ?4), rowid LIMIT ?6
	),
	keyword AS (
		SELECT rowid, score, row_number() OVER (ORDER BY score DESC, rowid) AS rank
		FROM lexical
	),
	semantic AS (
		SELECT rowid, 1.0 - distance AS score,
			row_number() OVER (ORDER BY distance, rowid) AS rank
		FROM vector_full_scan('products', 'embedding', ?7, max(?6 * 4, 256))
		ORDER BY distance, rowid LIMIT ?6
	),
	fused AS (
		SELECT rowid, SUM(weight / (?8 + rank)) AS fused
		FROM (
			SELECT rowid, rank, CAST(${LEXICAL_RRF_WEIGHT} AS REAL) AS weight FROM keyword
			UNION ALL
			SELECT rowid, rank, CAST(${SEMANTIC_RRF_WEIGHT} AS REAL) AS weight FROM semantic
		)
		GROUP BY rowid
	)
	SELECT p.id AS id, p.title AS title, p.description AS description,
		p.category AS category, p.tags_json AS tags_json, p.brand AS brand,
		p.price AS price, p.popularity_score AS popularity_score,
		p.freshness_score AS freshness_score, p.image_url AS image_url,
		f.fused AS fused,
		k.score AS lexical_score, k.rank AS lexical_rank,
		s.score AS semantic_score, s.rank AS semantic_rank
	FROM fused AS f
	JOIN products AS p ON p.rowid = f.rowid
	LEFT JOIN keyword AS k ON k.rowid = f.rowid
	LEFT JOIN semantic AS s ON s.rowid = f.rowid
	ORDER BY f.fused DESC, k.rank IS NULL, k.rank, s.rank
`;

const HYBRID_QUANTIZED_SQL = HYBRID_SQL.replaceAll(
	FULL_SCAN_PREFIX,
	QUANTIZE_SCAN_PREFIX,
);

const LEXICAL_HYBRID_SQL = `
	WITH lexical AS (
		SELECT rowid, -bm25(products_fts, ?1, ?2, ?3, ?4) AS score
		FROM products_fts WHERE products_fts MATCH ?5
		ORDER BY bm25(products_fts, ?1, ?2, ?3, ?4), rowid LIMIT ?6
	),
	keyword AS (
		SELECT rowid, score, row_number() OVER (ORDER BY score DESC, rowid) AS rank
		FROM lexical
	)
	SELECT p.id AS id, p.title AS title, p.description AS description,
		p.category AS category, p.tags_json AS tags_json, p.brand AS brand,
		p.price AS price, p.popularity_score AS popularity_score,
		p.freshness_score AS freshness_score, p.image_url AS image_url,
		(1.0 / (?7 + k.rank)) AS fused,
		k.score AS lexical_score, k.rank AS lexical_rank,
		NULL AS semantic_score, NULL AS semantic_rank
	FROM keyword AS k
	JOIN products AS p ON p.rowid = k.rowid
	ORDER BY k.rank ASC
`;

/** An empty phrase: valid FTS5 that matches no row (MATCH NULL is an error). */
const MATCH_NOTHING = '""';

const NEAREST_SQL = `
	SELECT p.id AS id, p.title AS title, p.description AS description,
		p.category AS category, p.tags_json AS tags_json, p.brand AS brand,
		p.price AS price, p.popularity_score AS popularity_score,
		p.freshness_score AS freshness_score, p.image_url AS image_url,
		1.0 - scan.distance AS score
	FROM vector_full_scan('products', 'embedding',
		(SELECT embedding FROM products WHERE id = ?1), max(?2 + 1, 64)) AS scan
	JOIN products AS p ON p.rowid = scan.rowid
	WHERE p.id <> ?1
	ORDER BY scan.distance, p.rowid LIMIT ?2
`;

const NEAREST_QUANTIZED_SQL = NEAREST_SQL.replaceAll(
	FULL_SCAN_PREFIX,
	QUANTIZE_SCAN_PREFIX,
);

const NEAREST_BY_VECTOR_QUANTIZED_SQL = `
	SELECT p.id AS id, p.title AS title, p.description AS description,
		p.category AS category, p.tags_json AS tags_json, p.brand AS brand,
		p.price AS price, p.popularity_score AS popularity_score,
		p.freshness_score AS freshness_score, p.image_url AS image_url,
		1.0 - scan.distance AS score
	FROM vector_quantize_scan('products', 'embedding', ?2, max(?3 + 1, 64)) AS scan
	JOIN products AS p ON p.rowid = scan.rowid
	WHERE p.id <> ?1
	ORDER BY scan.distance, p.rowid LIMIT ?3
`;

const VECTOR_SQL = `
	SELECT p.id AS id, p.title AS title, p.description AS description,
		p.category AS category, p.tags_json AS tags_json, p.brand AS brand,
		p.price AS price, p.popularity_score AS popularity_score,
		p.freshness_score AS freshness_score, p.image_url AS image_url,
		1.0 - scan.distance AS score
	FROM vector_full_scan('products', 'embedding', ?1, max(?2 * 4, 256)) AS scan
	JOIN products AS p ON p.rowid = scan.rowid
	ORDER BY scan.distance, p.rowid LIMIT ?2
`;

const VECTOR_QUANTIZED_SQL = VECTOR_SQL.replaceAll(
	FULL_SCAN_PREFIX,
	QUANTIZE_SCAN_PREFIX,
);

/**
 * Turn a user query into an FTS5 MATCH expression: every whitespace-separated
 * chunk becomes a quoted string, ORed together. Quoting neutralises FTS5 query
 * syntax (AND/NOT/NEAR, `*`, `^`, column filters); FTS5's own tokenizer still
 * splits and folds each chunk, so "Crème," matches "creme". OR keeps the old
 * any-term recall: a product matching one query word is a candidate.
 * Returns null when there is nothing to match.
 */
export function matchExpression(query: string): string | null {
	const chunks = query.split(/\s+/u).filter((chunk) => chunk.length > 0);
	if (chunks.length === 0) {
		return null;
	}
	return chunks.map((chunk) => `"${chunk.replaceAll('"', '""')}"`).join(" OR ");
}

function matchPrefixExpression(query: string): string | null {
	const chunks = query.split(/\s+/u).filter((chunk) => chunk.length > 0);
	return chunks.length === 0
		? null
		: chunks
				.map((chunk) => {
					const quoted = `"${chunk.replaceAll('"', '""')}"`;
					return /^[\p{L}\p{N}]+$/u.test(chunk)
						? `${quoted} OR ${quoted}*`
						: quoted;
				})
				.join(" OR ");
}

function isZeroVector(vector: Float32Array): boolean {
	return vector.every((v) => v === 0);
}

function asNumberOrNull(value: unknown): number | null {
	return typeof value === "number" ? value : null;
}

/** NaN or ±Infinity would poison every cosine; refuse them at the boundary. */
function assertFinite(values: Float32Array, what: string): void {
	if (!values.every(Number.isFinite)) {
		throw new RangeError(`${what} must be finite`);
	}
}

function vectorBlob(vector: Float32Array): Uint8Array {
	return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function quantizeVectorInt8(vector: Float32Array): Uint8Array {
	let maxAbs = 0;
	for (let i = 0; i < vector.length; i++) {
		const abs = Math.abs(vector[i] ?? 0);
		if (abs > maxAbs) {
			maxAbs = abs;
		}
	}
	const scale = maxAbs > 0 ? 127 / maxAbs : 0;
	const out = new Int8Array(vector.length);
	for (let i = 0; i < vector.length; i++) {
		out[i] = Math.max(
			-127,
			Math.min(127, Math.round((vector[i] ?? 0) * scale)),
		);
	}
	return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function hydrateProductRow(row: SqlRow): Product {
	let tags: string[] = [];
	if (typeof row.tags_json === "string") {
		try {
			const parsed = JSON.parse(row.tags_json) as unknown;
			if (Array.isArray(parsed)) {
				tags = parsed.map(String);
			}
		} catch {
			tags = [];
		}
	}
	return {
		id: String(row.id ?? ""),
		title: String(row.title ?? ""),
		description: String(row.description ?? ""),
		category: String(row.category ?? ""),
		subcategories: [],
		brand: String(row.brand ?? ""),
		price: Number(row.price ?? 0),
		currency: "USD",
		popularity_score: Number(row.popularity_score ?? 0),
		freshness_score: Number(row.freshness_score ?? 0),
		tags,
		image_url: String(row.image_url ?? ""),
		url: "",
		attributes: {},
	};
}

function affinityScore(
	product: Product,
	profile: SessionProfile,
	weights: ScoringWeights,
): number {
	const cat = profile.categoryAffinity.get(product.category) ?? 0;
	let tag = 0;
	if (product.tags.length > 0) {
		const total = product.tags.reduce(
			(sum, t) => sum + (profile.tagAffinity.get(t) ?? 0),
			0,
		);
		tag = total / product.tags.length;
	}
	const brand = product.brand
		? (profile.brandAffinity.get(product.brand) ?? 0)
		: 0;
	return weights.category * cat + weights.tag * tag + weights.brand * brand;
}

/** Verified IVF shard router and per-shard SQLite stream factory. */
export interface ShardedSqliteInput {
	readonly shardCount: number;
	readonly centroids: Float32Array;
	/** Which shards hold which words, read when a search first asks. */
	readonly shardWords: () => Promise<ShardWords>;
	readonly shardChunks: (shardIndex: number) => AsyncIterable<Uint8Array>;
}

/** The async catalogue surface the search engine uses. */
export interface CatalogueStore {
	replace(
		revision: CatalogueImport,
		options?: CatalogueSwapOptions,
	): Promise<void>;
	/**
	 * Atomically validate and import a canonical `catalogue.sqlite` database image
	 * in place without rebuilding FTS5 on cold boot.
	 */
	importSqlite?(
		bytes: Uint8Array,
		options?: CatalogueSwapOptions,
	): Promise<void>;
	/**
	 * Stream a canonical `catalogue.sqlite` database image chunk-by-chunk
	 * directly into OPFS without materializing a full-file buffer in memory.
	 */
	importSqliteFromChunks?(
		chunks: AsyncIterable<Uint8Array>,
		options?: CatalogueSwapOptions,
	): Promise<void>;
	/**
	 * Configure a multi-shard `IVF-TurboQuant` store and stream anchor `shard_00`
	 * into OPFS while keeping shards `01..K-1` demand-loaded.
	 */
	importShardedSqlite?(
		sharded: ShardedSqliteInput,
		options?: CatalogueSwapOptions,
	): Promise<void>;
	/**
	 * Fast path for warm reloads over a durable OPFS database: if the database
	 * already holds `revisionKey` with `expectedCount` products, re-registers
	 * `sqlite-vector` in place and returns `true` without re-importing.
	 */
	activateRevision?(
		revisionKey: string,
		expectedCount: number,
	): Promise<boolean>;
	/**
	 * Warm-reload fast path for sharded IVF catalogs over durable OPFS `shard_00`.
	 */
	activateShardedRevision?(
		revisionKey: string,
		expectedCount: number,
		sharded: ShardedSqliteInput,
	): Promise<boolean>;
	hybrid(
		query: string,
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<HybridRow>>;
	/**
	 * When none of the products `hybrid` `found` holds every word of `query`: those that do,
	 * from the shards its words point to. Only a sharded store has more to look through.
	 */
	findByWords?(
		query: string,
		vector: Float32Array,
		k: number,
		found: ReadonlyArray<Product>,
	): Promise<ReadonlyArray<HybridRow>>;
	vectorSearch(
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<ScoredId>>;
	nearest(id: string, k: number): Promise<ReadonlyArray<ScoredId>>;
	browseSql?(options?: CatalogueBrowseOptions): Promise<BrowseResponse>;
	productsByIds?(
		ids: ReadonlyArray<string>,
	): Promise<ReadonlyMap<string, Product>>;
	candidatePoolSql?(
		policy: "popularity" | "freshness" | "affinity_first",
		limit: number,
		profile: SessionProfile,
		weights: ScoringWeights,
	): Promise<SearchResult[]>;
	dispose(): Promise<void>;
}

export interface CatalogueStoreOptions {
	readonly dimension: number;
}

/** Opens a CatalogueStore at the bundle's embedding dimension. */
export type CatalogueStoreFactory = (
	options: CatalogueStoreOptions,
) => Promise<CatalogueStore>;

/**
 * Production factory: retire main's old OPFS vector pool, then open the
 * catalogue database through the @gainratio/browser SQL seam.
 */
export const openCatalogueStore: CatalogueStoreFactory = async ({
	dimension,
}) => {
	await retireLegacyVectorPool();
	return CatalogueDb.open(await openCatalogueSql(), dimension);
};

export interface CatalogueDbOpenDeps {
	readonly openSql?: () => Promise<CatalogueSql>;
	readonly importStream?: (
		chunks: AsyncIterable<Uint8Array>,
	) => Promise<SqlStorage>;
	readonly forceStreamImport?: boolean;
}

/** Catalogue search over one open SQLite database. */
export class CatalogueDb implements CatalogueStore {
	#sql: CatalogueSql;
	readonly #dimension: number;
	readonly #weights: LexicalWeights;
	readonly #openSql: () => Promise<CatalogueSql>;
	readonly #importStream: (
		chunks: AsyncIterable<Uint8Array>,
	) => Promise<SqlStorage>;
	readonly #customImportStream: boolean;
	readonly #recentProducts = new Map<string, Product>();
	#vectorType: "FLOAT32" | "INT8" | null = null;
	#quantized = false;
	#activeSwap: {
		readonly done: Promise<void>;
		readonly timeoutMs: number;
	} | null = null;

	private constructor(
		sql: CatalogueSql,
		dimension: number,
		weights: LexicalWeights,
		vectorType: "FLOAT32" | "INT8" | null = null,
		deps: CatalogueDbOpenDeps = {},
	) {
		this.#sql = sql;
		this.#dimension = dimension;
		this.#weights = weights;
		this.#vectorType = vectorType;
		this.#openSql = deps.openSql ?? openCatalogueSql;
		this.#importStream = deps.importStream ?? importCatalogueSqlFromChunks;
		this.#customImportStream =
			deps.forceStreamImport ?? deps.importStream !== undefined;
	}

	/** Create the schema and register the vector column; closes `sql` on failure. */
	public static async open(
		sql: CatalogueSql,
		dimension: number,
		weights: LexicalWeights = DEFAULT_LEXICAL_WEIGHTS,
		deps: CatalogueDbOpenDeps = {},
	): Promise<CatalogueDb> {
		try {
			if (!Number.isInteger(dimension) || dimension < 1) {
				throw new RangeError(`vector dimension must be a positive integer`);
			}
			const existing = await sql.query(
				"SELECT name FROM pragma_table_info('products')",
			);
			if (
				existing.length > 0 &&
				!existing.some((col) => col.name === "tags_json")
			) {
				await sql.exec(
					"DROP TABLE IF EXISTS products_fts; DROP TABLE IF EXISTS products;",
				);
			}
			await sql.exec(SCHEMA);
			await sql.exec(
				"CREATE TABLE IF NOT EXISTS _sqliteai_vector (tblname TEXT, colname TEXT, key TEXT, value ANY, PRIMARY KEY(tblname, colname, key))",
			);
			return new CatalogueDb(sql, dimension, weights, null, deps);
		} catch (error) {
			await sql.close();
			throw error;
		}
	}

	/**
	 * Replace the whole catalogue with one verified revision, atomically.
	 * Concurrent queries wait at the swap gate up to `swapTimeoutMs` (default
	 * 150 ms) and either run against the new revision or reject with
	 * {@link SqlSwapTimeoutError}.
	 */
	public async replace(
		revision: CatalogueImport,
		options?: CatalogueSwapOptions,
	): Promise<void> {
		const { products, vectors } = revision;
		const dim = this.#dimension;
		if (vectors.length !== products.length * dim) {
			throw new RangeError(
				`expected ${products.length * dim} vector values, got ${vectors.length}`,
			);
		}
		assertFinite(vectors, "catalogue vectors");
		const rows = products.map((product, row) => [
			row,
			product.id,
			product.title,
			product.description ?? "",
			product.category,
			product.tags.join(" "),
			JSON.stringify(product.tags),
			product.brand,
			product.price ?? 0,
			product.popularity_score ?? 0,
			product.freshness_score ?? 0,
			product.image_url ?? "",
			vectorBlob(vectors.subarray(row * dim, (row + 1) * dim)),
		]);
		const timeoutMs = options?.swapTimeoutMs ?? DEFAULT_SWAP_TIMEOUT_MS;
		await this.#withSwapGate(timeoutMs, async () => {
			this.#recentProducts.clear();
			await this.#ensureVectorInit("FLOAT32");
			await this.#sql.transaction([
				{ sql: "DELETE FROM products" },
				{
					sql: "INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
					rows,
				},
				{ sql: "INSERT INTO products_fts(products_fts) VALUES ('rebuild')" },
			]);
		});
	}

	/**
	 * Fast path for warm reloads over OPFS: if the persisted SQLite database
	 * already holds `revisionKey` with `expectedCount` products, re-registers
	 * `sqlite-vector` in place and returns `true` without re-importing.
	 */
	public async activateRevision(
		revisionKey: string,
		expectedCount: number,
	): Promise<boolean> {
		if (revisionKey.length === 0 || expectedCount <= 0) {
			return false;
		}
		return this.#withSwapGate(DEFAULT_SWAP_TIMEOUT_MS, async () => {
			const [row] = await this.#sql.query(
				`SELECT
					(SELECT value FROM _sqliteai_vector WHERE tblname = '_edgereco' AND colname = 'bundle' AND key = 'revision') AS rev,
					(SELECT count(*) FROM products) AS n,
					(SELECT length(embedding) FROM products LIMIT 1) AS len`,
			);
			if (
				row === undefined ||
				String(row.rev ?? "") !== revisionKey ||
				Number(row.n ?? 0) !== expectedCount
			) {
				return false;
			}
			const int8Bytes = this.#dimension;
			const sampleLen = Number(row.len ?? -1);
			const targetType =
				sampleLen === int8Bytes || sampleLen === 0 ? "INT8" : "FLOAT32";
			this.#vectorType = null;
			await this.#ensureVectorInit(targetType);
			return true;
		});
	}

	/**
	 * Atomically validate and swap in a canonical pre-built `catalogue.sqlite`
	 * database image (including its pre-populated `products_fts` FTS5 shadow
	 * tables and `embedding` BLOBs), then re-register `sqlite-vector` on
	 * `products.embedding`.
	 */
	public async importSqlite(
		bytes: Uint8Array,
		options?: CatalogueSwapOptions,
	): Promise<void> {
		const importDatabase = this.#sql.importDatabase;
		if (importDatabase === undefined) {
			throw new Error("SQL connection does not support importDatabase");
		}
		const timeoutMs = options?.swapTimeoutMs ?? DEFAULT_SWAP_TIMEOUT_MS;
		const f32Bytes = this.#dimension * Float32Array.BYTES_PER_ELEMENT;
		const int8Bytes = this.#dimension;
		await this.#withSwapGate(timeoutMs, async () => {
			this.#recentProducts.clear();
			if (bytes.byteLength > 1_000_000) {
				await this.#sql.exec(
					"DROP TABLE IF EXISTS products_fts; DROP TABLE IF EXISTS vector0_products_embedding; DROP TABLE IF EXISTS products; DELETE FROM _sqliteai_vector; VACUUM;",
				);
			}
			await this.#sql.exec("PRAGMA shrink_memory;");
			await importDatabase.call(this.#sql, bytes, {
				virtualTableModules: ["fts5"],
				swapTimeoutMs: timeoutMs,
				expectedSchema: {
					checks: [
						"SELECT count(*) = 1 FROM sqlite_schema WHERE type = 'table' AND name = 'products'",
						"SELECT count(*) = 1 FROM sqlite_schema WHERE type = 'table' AND name = 'products_fts'",
						`SELECT count(*) = 0 FROM (SELECT length(embedding) AS len FROM products LIMIT 64) WHERE len NOT IN (${f32Bytes}, ${int8Bytes}, 0)`,
					],
				},
			});
			const [sample] = await this.#sql.query(
				"SELECT length(embedding) AS len FROM products LIMIT 1",
			);
			const sampleLen = Number(sample?.len ?? -1);
			const targetType =
				sampleLen === int8Bytes || sampleLen === 0 ? "INT8" : "FLOAT32";
			this.#vectorType = null;
			await this.#ensureVectorInit(targetType);
			if (
				options?.revisionKey !== undefined &&
				options.revisionKey.length > 0
			) {
				await this.#sql.query(
					"INSERT OR REPLACE INTO _sqliteai_vector (tblname, colname, key, value) VALUES ('_edgereco', 'bundle', 'revision', ?)",
					[options.revisionKey],
				);
			}
		});
	}

	/**
	 * Stream a canonical `catalogue.sqlite` image chunk-by-chunk directly into
	 * the OPFS SQLite database without materializing a full-file JS buffer or an
	 * in-memory SQLite database.
	 */
	public async importSqliteFromChunks(
		chunks: AsyncIterable<Uint8Array>,
		options?: CatalogueSwapOptions,
	): Promise<void> {
		const timeoutMs = options?.swapTimeoutMs ?? DEFAULT_STREAM_SWAP_TIMEOUT_MS;
		const storageReason = (this.#sql.storage as { readonly reason?: string })
			.reason;
		const canStreamToOpfs =
			this.#customImportStream ||
			this.#sql.storage.persistence === "opfs" ||
			(storageReason !== "pool-in-use" && typeof Worker === "undefined");
		if (!canStreamToOpfs) {
			const parts: Uint8Array[] = [];
			let total = 0;
			for await (const chunk of chunks) {
				parts.push(chunk);
				total += chunk.byteLength;
			}
			const combined = new Uint8Array(total);
			let offset = 0;
			for (const part of parts) {
				combined.set(part, offset);
				offset += part.byteLength;
			}
			await this.importSqlite(combined, options);
			return;
		}
		await this.#withSwapGate(timeoutMs, async () => {
			this.#recentProducts.clear();
			await this.#sql.close();
			let importError: unknown;
			try {
				await this.#importStream(chunks);
			} catch (error) {
				importError = error;
			}
			this.#sql = await this.#openSql();
			if (importError !== undefined) {
				throw importError;
			}
			await this.#verifyAndActivateImportedCatalogue(options?.revisionKey);
		});
	}

	async #verifyAndActivateImportedCatalogue(
		revisionKey?: string,
	): Promise<void> {
		const f32Bytes = this.#dimension * Float32Array.BYTES_PER_ELEMENT;
		const int8Bytes = this.#dimension;
		const [schemaRow] = await this.#sql.query(
			`SELECT
				(SELECT count(*) = 1 FROM sqlite_schema WHERE type = 'table' AND name = 'products') AS has_products,
				(SELECT count(*) = 1 FROM sqlite_schema WHERE type = 'table' AND name = 'products_fts') AS has_fts`,
		);
		if (
			Number(schemaRow?.has_products ?? 0) !== 1 ||
			Number(schemaRow?.has_fts ?? 0) !== 1
		) {
			throw new Error(
				"imported SQLite catalogue is missing required products/products_fts tables",
			);
		}
		const [badLenRow] = await this.#sql.query(
			`SELECT count(*) AS bad FROM (SELECT length(embedding) AS len FROM products LIMIT 64) WHERE len NOT IN (${f32Bytes}, ${int8Bytes}, 0)`,
		);
		if (Number(badLenRow?.bad ?? 0) !== 0) {
			throw new Error(
				`imported SQLite catalogue has embedding byte length outside (${f32Bytes}, ${int8Bytes}, 0)`,
			);
		}
		await this.#sql.exec(
			"CREATE TABLE IF NOT EXISTS _sqliteai_vector (tblname TEXT, colname TEXT, key TEXT, value ANY, PRIMARY KEY(tblname, colname, key))",
		);
		const [sample] = await this.#sql.query(
			"SELECT length(embedding) AS len FROM products LIMIT 1",
		);
		const sampleLen = Number(sample?.len ?? -1);
		const targetType =
			sampleLen === int8Bytes || sampleLen === 0 ? "INT8" : "FLOAT32";
		this.#vectorType = null;
		await this.#ensureVectorInit(targetType);
		if (revisionKey !== undefined && revisionKey.length > 0) {
			await this.#sql.query(
				"INSERT OR REPLACE INTO _sqliteai_vector (tblname, colname, key, value) VALUES ('_edgereco', 'bundle', 'revision', ?)",
				[revisionKey],
			);
		}
	}

	/** Number of products in the database. */
	public async count(): Promise<number> {
		return this.#readThroughGate(async () => {
			const [row] = await this.#sql.query("SELECT count(*) AS n FROM products");
			return Number(row?.n ?? 0);
		});
	}

	/** Optional global catalog/category totals stored on anchor shard `0`. */
	public async globalCounts(): Promise<ReadonlyMap<string, number> | null> {
		return this.#readThroughGate(async () => {
			const [exists] = await this.#sql.query(
				"SELECT count(*) AS ok FROM sqlite_schema WHERE type = 'table' AND name = '_edgereco_global_counts'",
			);
			if (Number(exists?.ok) !== 1) {
				return null;
			}
			const rows = await this.#sql.query(
				"SELECT category, total FROM _edgereco_global_counts",
			);
			return new Map(rows.map((r) => [String(r.category), Number(r.total)]));
		});
	}

	/** Hydrate specific products by ID from the SQLite `products` table. */
	public async productsByIds(
		ids: ReadonlyArray<string>,
	): Promise<ReadonlyMap<string, Product>> {
		if (ids.length === 0) {
			return new Map();
		}
		return this.#readThroughGate(async () => {
			const unique = [...new Set(ids)];
			const out = new Map<string, Product>();
			const missing: string[] = [];
			for (const id of unique) {
				const cached = this.#recentProducts.get(id);
				if (cached !== undefined) {
					out.set(id, cached);
				} else {
					missing.push(id);
				}
			}
			if (missing.length === 0) {
				return out;
			}
			const placeholders = missing.map((_, i) => `?${i + 1}`).join(", ");
			const rows = await this.#sql.query(
				`SELECT ${PRODUCT_COLUMNS} FROM products WHERE id IN (${placeholders})`,
				missing,
			);
			for (const row of rows) {
				const product = this.#cacheHydratedRow(row);
				out.set(product.id, product);
			}
			return out;
		});
	}

	/**
	 * SQL-backed candidate pool selection for `popularity`, `freshness`, and
	 * `affinity_first` recommendation policies over large SQLite-backed catalogs.
	 */
	public async candidatePoolSql(
		policy: "popularity" | "freshness" | "affinity_first",
		limit: number,
		profile: SessionProfile,
		weights: ScoringWeights,
	): Promise<SearchResult[]> {
		return this.#readThroughGate(async () => {
			const size = Math.max(1, limit * 5);
			if (policy === "popularity") {
				const rows = await this.#sql.query(POPULARITY_POOL_SQL, [size]);
				return rows.map((row) => {
					const product = hydrateProductRow(row);
					return {
						product,
						score: product.popularity_score,
						score_components: null,
					};
				});
			}
			if (policy === "freshness") {
				const rows = await this.#sql.query(FRESHNESS_POOL_SQL, [size]);
				return rows.map((row) => {
					const product = hydrateProductRow(row);
					return {
						product,
						score: product.freshness_score,
						score_components: null,
					};
				});
			}
			const cats =
				weights.category > 0
					? [...profile.categoryAffinity.entries()]
							.filter(([, v]) => v > 0)
							.map(([k]) => k)
					: [];
			const brands =
				weights.brand > 0
					? [...profile.brandAffinity.entries()]
							.filter(([, v]) => v > 0)
							.map(([k]) => k)
					: [];
			const tags =
				weights.tag > 0
					? [...profile.tagAffinity.entries()]
							.filter(([, v]) => v > 0)
							.map(([k]) => k)
					: [];
			if (cats.length === 0 && brands.length === 0 && tags.length === 0) {
				const rows = await this.#sql.query(POPULARITY_POOL_SQL, [size]);
				return rows.map((row) => {
					const product = hydrateProductRow(row);
					return {
						product,
						score: product.popularity_score,
						score_components: null,
					};
				});
			}
			const clauses: string[] = [];
			const bind: (string | number)[] = [];
			if (cats.length > 0) {
				const ph = cats.map((_, i) => `?${bind.length + i + 1}`).join(", ");
				clauses.push(`category IN (${ph})`);
				bind.push(...cats);
			}
			if (brands.length > 0) {
				const ph = brands.map((_, i) => `?${bind.length + i + 1}`).join(", ");
				clauses.push(`brand IN (${ph})`);
				bind.push(...brands);
			}
			if (tags.length > 0) {
				const ftsExpr = tags
					.map((t) => `tags:"${t.replaceAll('"', '""')}"`)
					.join(" OR ");
				clauses.push(
					`rowid IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?${bind.length + 1})`,
				);
				bind.push(ftsExpr);
			}
			const matchCap = Math.max(size * 6, 300);
			bind.push(matchCap);
			const matchSql = `
				SELECT ${PRODUCT_COLUMNS}
				FROM products
				WHERE ${clauses.join(" OR ")}
				ORDER BY popularity_score DESC, rowid ASC
				LIMIT ?${bind.length}
			`;
			const matchRows = await this.#sql.query(matchSql, bind);
			const matches = matchRows
				.map(hydrateProductRow)
				.filter((p) => affinityScore(p, profile, weights) > 0);
			let pool: Product[] = matches;
			if (matches.length < limit) {
				const popRows = await this.#sql.query(POPULARITY_POOL_SQL, [size]);
				const seen = new Set(matches.map((p) => p.id));
				pool = [...matches];
				for (const row of popRows) {
					const p = hydrateProductRow(row);
					if (!seen.has(p.id)) {
						seen.add(p.id);
						pool.push(p);
					}
				}
			}
			return pool.map((product) => ({
				product,
				score: product.popularity_score,
				score_components: null,
			}));
		});
	}

	/**
	 * SQL-backed browse query over `products` (category filter, limit/offset
	 * pagination, total count, and sorted distinct category list).
	 */
	public async browseSql(
		options: CatalogueBrowseOptions = {},
	): Promise<BrowseResponse> {
		return this.#readThroughGate(async () => {
			const category = options.category ?? null;
			const limit = Math.max(0, options.limit ?? 24);
			const offset = Math.max(0, options.offset ?? 0);
			const [rows, totalRows, categoryRows] = await Promise.all([
				this.#sql.query(BROWSE_ROWS_SQL, [category, limit, offset]),
				this.#sql.query(BROWSE_TOTAL_SQL, [category]),
				this.#sql.query(BROWSE_CATEGORIES_SQL),
			]);
			return {
				products: rows.map(hydrateProductRow),
				total: Number(totalRows[0]?.total ?? 0),
				categories: categoryRows.map((r) => String(r.category)),
			};
		});
	}

	/**
	 * Hybrid retrieval in one statement: FTS5 bm25 top-k and exact cosine top-k,
	 * fused by RRF. A query with no matchable text contributes no keyword list.
	 */
	public async hybrid(
		query: string,
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<HybridRow>> {
		this.#assertVector(vector);
		return this.#readThroughGate(async () => {
			const w = this.#weights;
			if (isZeroVector(vector)) {
				const rows = await this.#sql.query(LEXICAL_HYBRID_SQL, [
					w.title,
					w.category,
					w.tags,
					w.brand,
					matchPrefixExpression(query) ?? MATCH_NOTHING,
					Math.max(0, k),
					RRF_K,
				]);
				return rows.map((row) => {
					this.#cacheHydratedRow(row);
					return {
						id: String(row.id),
						fused: Number(row.fused),
						lexicalScore: asNumberOrNull(row.lexical_score),
						lexicalRank: asNumberOrNull(row.lexical_rank),
						semanticScore: null,
						semanticRank: null,
					};
				});
			}
			if (this.#vectorType === null) {
				await this.#ensureVectorInit("FLOAT32");
			}
			const rows = await this.#sql.query(
				this.#quantized ? HYBRID_QUANTIZED_SQL : HYBRID_SQL,
				[
					w.title,
					w.category,
					w.tags,
					w.brand,
					matchExpression(query) ?? MATCH_NOTHING,
					Math.max(0, k),
					this.#encodeQueryVector(vector),
					RRF_K,
				],
			);
			return rows.map((row) => {
				this.#cacheHydratedRow(row);
				return {
					id: String(row.id),
					fused: Number(row.fused),
					lexicalScore: asNumberOrNull(row.lexical_score),
					lexicalRank: asNumberOrNull(row.lexical_rank),
					semanticScore: asNumberOrNull(row.semantic_score),
					semanticRank: asNumberOrNull(row.semantic_rank),
				};
			});
		});
	}

	/** Exact cosine top-k for a query vector, ties broken by bundle row. */
	public async vectorSearch(
		vector: Float32Array,
		k: number,
	): Promise<ReadonlyArray<ScoredId>> {
		this.#assertVector(vector);
		return this.#readThroughGate(async () => {
			if (this.#vectorType === null) {
				await this.#ensureVectorInit("FLOAT32");
			}
			return this.#scored(this.#quantized ? VECTOR_QUANTIZED_SQL : VECTOR_SQL, [
				this.#encodeQueryVector(vector),
				Math.max(0, k),
			]);
		});
	}

	/** Top-k neighbours of a stored product, the product itself excluded. */
	public async nearest(
		id: string,
		k: number,
	): Promise<ReadonlyArray<ScoredId>> {
		return this.#readThroughGate(async () => {
			if (this.#vectorType === null) {
				await this.#ensureVectorInit("FLOAT32");
			}
			const [knownRow] = await this.#sql.query(
				"SELECT rowid, length(embedding) AS len FROM products WHERE id = ?",
				[id],
			);
			if (knownRow === undefined) {
				throw new Error(`unknown product id: ${id}`);
			}
			const embLen = Number(knownRow.len);
			if (embLen === 0 && this.#quantized) {
				const seedVec = await this.#decodeQuantizedSeedVector(
					Number(knownRow.rowid),
				);
				return this.#scored(NEAREST_BY_VECTOR_QUANTIZED_SQL, [
					id,
					this.#encodeQueryVector(seedVec),
					Math.max(0, k),
				]);
			}
			return this.#scored(
				this.#quantized ? NEAREST_QUANTIZED_SQL : NEAREST_SQL,
				[id, Math.max(0, k)],
			);
		});
	}

	async #decodeQuantizedSeedVector(targetRowid: number): Promise<Float32Array> {
		const [block] = await this.#sql.query(
			"SELECT rowid1, data FROM vector0_products_embedding WHERE ?1 BETWEEN rowid1 AND rowid2 LIMIT 1",
			[targetRowid],
		);
		const rawData = block?.data;
		const bytes = ArrayBuffer.isView(rawData)
			? new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength)
			: new Uint8Array(0);
		return (
			decodeTurboQuantRow(
				bytes,
				Number(block?.rowid1),
				targetRowid,
				this.#dimension,
			) ?? new Float32Array(this.#dimension)
		);
	}

	public dispose(): Promise<void> {
		return this.#sql.close();
	}

	async #ensureVectorInit(targetType: "FLOAT32" | "INT8"): Promise<void> {
		if (this.#vectorType === targetType) {
			return;
		}
		const [pragmaRow] = await this.#sql.query(
			"SELECT (SELECT hard_heap_limit FROM pragma_hard_heap_limit) AS hard_limit, (SELECT cache_size FROM pragma_cache_size) AS cache_kib",
		);
		const hardLimit = Number(pragmaRow?.hard_limit ?? 0);
		const currentCacheKiB = Math.abs(Number(pragmaRow?.cache_kib ?? 0));
		const cacheSql =
			hardLimit > 0 && hardLimit <= 67_108_864
				? "PRAGMA cache_size = -16384; PRAGMA soft_heap_limit = 25165824;"
				: currentCacheKiB < 32_768
					? "PRAGMA cache_size = -32768;"
					: "";
		await this.#sql.exec(
			`${cacheSql} CREATE TABLE IF NOT EXISTS _sqliteai_vector (tblname TEXT, colname TEXT, key TEXT, value ANY, PRIMARY KEY(tblname, colname, key));`,
		);
		if (targetType === "INT8") {
			const [meta] = await this.#sql.query(
				`SELECT
					(SELECT count(*) FROM products) AS n,
					(SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'vector0_products_embedding') AS has_q`,
			);
			const rowCount = Number(meta?.n ?? 0);
			const hasQuantizedTable = Number(meta?.has_q ?? 0) === 1;
			if (rowCount >= MIN_TURBOQUANT_ROWS || hasQuantizedTable) {
				try {
					let reuseExisting = false;
					if (hasQuantizedTable) {
						const [qMeta] = await this.#sql.query(
							"SELECT COALESCE(SUM(counter), 0) AS qn, COALESCE(MAX(length(data)), 0) AS max_bytes, COALESCE(SUM(length(data)), 0) AS total_bytes FROM vector0_products_embedding",
						);
						const bytesPerQuantizedRow =
							12 + Math.ceil((this.#dimension * 2) / 8);
						const maxExpectedBytes = Math.max(
							rowCount * bytesPerQuantizedRow * 2,
							2_097_152,
						);
						reuseExisting =
							Number(qMeta?.qn ?? 0) === rowCount &&
							Number(qMeta?.max_bytes ?? 0) <= maxExpectedBytes &&
							Number(qMeta?.total_bytes ?? 0) <= maxExpectedBytes;
					}
					if (!reuseExisting) {
						await this.#sql.exec(
							"DELETE FROM _sqliteai_vector WHERE tblname = 'products' AND colname = 'embedding'; DROP TABLE IF EXISTS vector0_products_embedding; PRAGMA shrink_memory;",
						);
					}
					await this.#sql.query(
						"SELECT vector_init('products', 'embedding', ?) AS initialized",
						[
							`dimension=${this.#dimension},type=INT8,distance=COSINE,qtype=TURBOQUANT,qbits=2,max_memory=1MB`,
						],
					);
					if (!reuseExisting) {
						await this.#sql.query(
							"SELECT vector_quantize('products', 'embedding') AS quantized",
						);
					}
					this.#vectorType = targetType;
					this.#quantized = true;
					return;
				} catch {
					// If an in-memory fallback DB hits hard_heap_limit during quantization,
					// clean up and fall through to streaming vector_full_scan.
				}
			}
		}
		await this.#sql.exec(
			"DELETE FROM _sqliteai_vector WHERE tblname = 'products' AND colname = 'embedding'; DROP TABLE IF EXISTS vector0_products_embedding; PRAGMA shrink_memory;",
		);
		await this.#sql.query(
			"SELECT vector_init('products', 'embedding', ?) AS initialized",
			[
				`dimension=${this.#dimension},type=${targetType},distance=COSINE,max_memory=1MB`,
			],
		);
		this.#vectorType = targetType;
		this.#quantized = false;
	}

	async #withSwapGate<T>(
		timeoutMs: number,
		work: () => Promise<T>,
	): Promise<T> {
		const previous = this.#activeSwap?.done ?? Promise.resolve();
		let releaseGate: () => void = () => undefined;
		const done = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const entry = { done, timeoutMs };
		this.#activeSwap = entry;
		try {
			await previous;
			return await work();
		} finally {
			releaseGate();
			if (this.#activeSwap === entry) {
				this.#activeSwap = null;
			}
		}
	}

	async #readThroughGate<T>(read: () => Promise<T>): Promise<T> {
		const active = this.#activeSwap;
		if (active !== null) {
			await waitWithSwapTimeout(active.done, active.timeoutMs);
		}
		return read();
	}

	async #scored(sql: string, bind: SqlBind): Promise<ReadonlyArray<ScoredId>> {
		const rows: ReadonlyArray<SqlRow> = await this.#sql.query(sql, bind);
		return rows.map((row) => {
			this.#cacheHydratedRow(row);
			return {
				id: String(row.id),
				score: Number(row.score),
			};
		});
	}

	#cacheHydratedRow(row: SqlRow): Product {
		const product = hydrateProductRow(row);
		if (
			this.#recentProducts.size >= MAX_RECENT_PRODUCTS &&
			!this.#recentProducts.has(product.id)
		) {
			const oldest = this.#recentProducts.keys().next().value;
			if (oldest !== undefined) {
				this.#recentProducts.delete(oldest);
			}
		}
		this.#recentProducts.set(product.id, product);
		return product;
	}

	#encodeQueryVector(vector: Float32Array): Uint8Array {
		return this.#vectorType === "INT8"
			? quantizeVectorInt8(vector)
			: vectorBlob(vector);
	}

	#assertVector(vector: Float32Array): void {
		if (vector.length !== this.#dimension) {
			throw new RangeError(
				`query vector has dimension ${vector.length}; expected ${this.#dimension}`,
			);
		}
		assertFinite(vector, "query vector");
	}
}

function waitWithSwapTimeout(
	done: Promise<void>,
	timeoutMs: number,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new SqlSwapTimeoutError(timeoutMs));
		}, timeoutMs);
		void done.then(() => {
			clearTimeout(timer);
			resolve();
		});
	});
}
