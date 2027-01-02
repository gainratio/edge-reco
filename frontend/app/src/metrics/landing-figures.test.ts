import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import landingCopy from "../locales/en/landing.json";
import firstSearch from "./first-search-measurement.json";
import {
	BUNDLE_SIZE,
	CATALOG_PRODUCTS,
	FIRST_SEARCH,
	LANDING_MEASURED_ON,
	LANDING_METRICS,
	LANDING_QUALITY_METRICS,
	QUALITY_NATURAL_QUERIES,
	QUALITY_SCORER,
} from "./landing-figures";
import measurement from "./live-measurement.json";
import relevance from "./relevance-measurement.json";

const here = dirname(fileURLToPath(import.meta.url)); // …/frontend/app/src/metrics
const repoRoot = join(here, "../../../..");
const readme = () => readFileSync(join(repoRoot, "README.md"), "utf8");

/** Total bytes of every file under `dir`, recursively. */
const dirBytes = (dir: string): number =>
	readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
		const path = join(dir, entry.name);
		return sum + (entry.isDirectory() ? dirBytes(path) : statSync(path).size);
	}, 0);

/**
 * How far BUNDLE_SIZE may sit from the bundle's real byte count: ±10%.
 *
 * Rounding a real size to one decimal place ("1.5 MB") already costs up to
 * ±0.05 MB — about 3% here — so a tighter band would go red on a republish that
 * changed nothing meaningful. 10% still leaves headroom for ordinary chunk churn
 * while catching the failure that actually happened: the constant read "2.2 MB"
 * against a 1.5 MB bundle, ~45% high, and rendered that to users in two places.
 */
const BUNDLE_SIZE_TOLERANCE = 0.1;

const tile = (id: string) => {
	const found = LANDING_METRICS.find((m) => m.id === id);
	if (!found) throw new Error(`no landing tile with id "${id}"`);
	return found;
};

/** Median of the raw runs, computed here rather than trusted from the source. */
const median = (xs: readonly number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	// Odd length: lo === hi. An empty list yields NaN, which no tile test accepts.
	const lo = s[Math.floor((s.length - 1) / 2)] ?? Number.NaN;
	const hi = s[Math.ceil((s.length - 1) / 2)] ?? Number.NaN;
	return (lo + hi) / 2;
};

/** Every string leaf of a nested i18n catalog. */
const strings = (node: unknown): string[] =>
	typeof node === "string"
		? [node]
		: Object.values(node as Record<string, unknown>).flatMap(strings);

// Guard the representative catalog count against the committed signed bundle, so
// the landing's figure can't silently rot if the catalog ever changes. This is the
// single place the number is asserted true — every landing reference derives from it.
describe("landing-figures", () => {
	it("CATALOG_PRODUCTS matches the committed signed bundle product_count", () => {
		const catalogDir = join(repoRoot, "backend/examples/catalog");
		const latest = JSON.parse(
			readFileSync(join(catalogDir, "latest"), "utf8"),
		) as { manifest_hash: string };
		const manifest = JSON.parse(
			readFileSync(join(catalogDir, "manifest", latest.manifest_hash), "utf8"),
		) as {
			files: ReadonlyArray<{
				path: string;
				chunks: ReadonlyArray<{ hash: string }>;
			}>;
		};
		const metaEntry = manifest.files.find(
			(f) => f.path === "catalog_meta.json",
		);
		if (!metaEntry) throw new Error("catalog_meta.json missing from manifest");
		const metaBytes = Buffer.concat(
			metaEntry.chunks.map((c) =>
				zstdDecompressSync(readFileSync(join(catalogDir, "chunk", c.hash))),
			),
		);
		const meta = JSON.parse(metaBytes.toString("utf8")) as {
			product_count: number;
		};
		expect(CATALOG_PRODUCTS).toBe(meta.product_count);
	});

	// Same idea as the count guard above, for the other figure tied to the committed
	// bundle. The page tells a store owner BUNDLE_SIZE, under "Before you use it". It was
	// unguarded once, and drifted ~45% high without anything failing. Measure the bundle
	// instead of trusting the string.
	it("BUNDLE_SIZE matches the committed bundle's size on disk", () => {
		const measuredMb =
			dirBytes(join(repoRoot, "backend/examples/catalog")) / 1e6;
		const claimedMb = Number.parseFloat(BUNDLE_SIZE); // "1.5 MB" -> 1.5
		const drift = Math.abs(claimedMb - measuredMb) / measuredMb;
		expect(drift).toBeLessThanOrEqual(BUNDLE_SIZE_TOLERANCE);
	});

	it("lists the four recorded speeds", () => {
		expect(LANDING_METRICS).toHaveLength(4);
	});
});

// This repo once published THREE different values for the same three metrics —
// README.md, these tiles, and the live app all disagreed, and nothing failed.
// These tests make that specific silent drift impossible: the figures live here
// and only here, and they must stay in the neighbourhood of a real measurement.
describe("performance figures live in exactly one place", () => {
	it("README.md states no millisecond timing", () => {
		// The only `<n>ms` strings the README ever held were the perf claims.
		expect(readme().match(/\d+(\.\d+)?\s?ms\b/g)).toBeNull();
	});

	it("README.md states no JS heap size", () => {
		// Scoped to heap so legitimate artifact sizes ("~23 MB" model) still pass.
		const heapClaim =
			/heap[^.\n]*?\d+(\.\d+)?\s?(MB|MiB)|\d+(\.\d+)?\s?(MB|MiB)[^.\n]*?heap/i;
		expect(readme()).not.toMatch(heapClaim);
	});

	it("README.md states no cold-boot time", () => {
		const bootClaim =
			/cold (boot|start)[^.\n]*?\d+(\.\d+)?\s?s\b|\d+(\.\d+)?\s?s\b[^.\n]*?cold (boot|start)/i;
		expect(readme()).not.toMatch(bootClaim);
	});

	it("README.md pins no deployed commit SHA", () => {
		// It once claimed bcd1713… was deployed while a89e0ba… actually was. A SHA
		// goes stale on the very next deploy; build.json is the live answer.
		expect(readme().match(/\b[0-9a-f]{40}\b/g)).toBeNull();
	});
});

// The landing once said "~1.2 s" to first results. A real first visit to the live
// site took over twice that, because the number came from a local headless run
// serving the model from localhost. Now every performance tile is computed from
// live-measurement.json (written by `pnpm run measure:live` against the deployed
// site), and these tests recompute each figure from the raw runs.
describe("landing performance tiles quote the recorded live measurement", () => {
	it("the recording is a real multi-run measurement of the live site", () => {
		expect(measurement.target).toBe("https://edge-reco.com/");
		expect(measurement.coldStartMs.length).toBeGreaterThanOrEqual(5);
		expect(measurement.warmStartMs.length).toBeGreaterThanOrEqual(5);
		expect(measurement.searchP50Ms.length).toBeGreaterThanOrEqual(5);
		expect(measurement.heapMb.length).toBeGreaterThanOrEqual(5);
	});

	it("the first-visit tile is the median cold run, in seconds", () => {
		const coldS = median(measurement.coldStartMs) / 1000;
		expect(tile("coldStart").num).toBe(`~${coldS.toFixed(1)}`);
		expect(tile("coldStart").unit).toBe("s");
	});

	it("the first-visit tile's sub-line is the median warm run", () => {
		const warmS = median(measurement.warmStartMs) / 1000;
		expect(tile("coldStart").vars?.warm).toBe(`${warmS.toFixed(1)} s`);
	});

	// Recorded on its own, later than the rest: a new visitor, the store open, and the
	// search the front page shows.
	it("a first search's wait and download are medians of its own recording", () => {
		expect(firstSearch.target).toBe("https://edge-reco.com/");
		expect(firstSearch.waitMs.length).toBeGreaterThanOrEqual(5);
		expect(firstSearch.downloadMb).toHaveLength(firstSearch.waitMs.length);
		const seconds = median(firstSearch.waitMs) / 1000;
		const megabytes = Math.round(median(firstSearch.downloadMb));
		expect(FIRST_SEARCH.wait).toBe(Math.round(seconds));
		expect(FIRST_SEARCH.download).toBe(`${megabytes} MB`);
		expect(tile("firstSearch").num).toBe(`~${seconds.toFixed(1)}`);
		expect(tile("firstSearch").vars?.download).toBe(FIRST_SEARCH.download);
	});

	it("the latency tile is the median per-session search p50", () => {
		const p50 = Math.round(median(measurement.searchP50Ms));
		expect(tile("latency").num).toBe(`~${p50}`);
	});

	it("the heap tile is the median heap reading", () => {
		const heap = Math.round(median(measurement.heapMb));
		expect(tile("heap").num).toBe(`~${heap}`);
	});

	it("the band names the date of the measurement it quotes", () => {
		expect(LANDING_MEASURED_ON).toBe(measurement.measuredAt.slice(0, 10));
	});

	it("the landing copy hardcodes no timing or size of its own", () => {
		// Numbers reach the page only through interpolation from this module.
		const unitClaim = /\d+(\.\d+)?\s?(ms|s|MB|MiB)\b/;
		for (const text of strings(landingCopy)) {
			expect(text).not.toMatch(unitClaim);
		}
	});
});

describe("landing search-quality tiles quote the Assay relevance measurement", () => {
	const qTile = (id: string) => {
		const found = LANDING_QUALITY_METRICS.find((m) => m.id === id);
		if (!found) throw new Error(`no quality tile with id "${id}"`);
		return found;
	};

	it("exposes six Assay trec_eval quality tiles and provenance", () => {
		expect(LANDING_QUALITY_METRICS).toHaveLength(6);
		expect(QUALITY_SCORER).toBe(relevance.scorer);
		expect(QUALITY_SCORER).toContain("assay-engine");
		expect(QUALITY_NATURAL_QUERIES).toBe(relevance.natural.k10.queryCount);
	});

	it("recomputes Precision, Recall, F1, nDCG, MRR, and negative guards from relevance-measurement.json", () => {
		expect(qTile("precision").num).toBe(
			(relevance.natural.k10.precision * 100).toFixed(1),
		);
		expect(qTile("recall").num).toBe(
			(
				(relevance.natural.k24.recall /
					relevance.natural.k24.oracleRecallCeiling) *
				100
			).toFixed(1),
		);
		expect(qTile("recall").vars?.r24).toBe(
			`${(relevance.natural.k24.recall * 100).toFixed(1)}%`,
		);
		expect(qTile("recall").vars?.ceiling).toBe(
			`${(relevance.natural.k24.oracleRecallCeiling * 100).toFixed(1)}%`,
		);
		expect(qTile("f1").num).toBe(relevance.natural.k24.f1.toFixed(2));
		expect(qTile("f1").vars?.ceiling).toBe(
			relevance.natural.k24.oracleF1Ceiling.toFixed(2),
		);
		expect(qTile("ndcg").num).toBe(relevance.natural.k10.ndcg.toFixed(2));
		expect(qTile("ndcg").vars?.ciLow).toBe(
			relevance.natural.k10.ndcgCiLow.toFixed(2),
		);
		expect(qTile("ndcg").vars?.ciHigh).toBe(
			relevance.natural.k10.ndcgCiHigh.toFixed(2),
		);
		expect(qTile("mrr").num).toBe(relevance.natural.k10.mrr.toFixed(2));
		expect(qTile("negatives").num).toBe(
			`${relevance.negatives.fullDepthPages}/${relevance.negatives.queryCount}`,
		);
	});
});
