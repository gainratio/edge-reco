import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import landingCopy from "../locales/en/landing.json";
import firstSearch from "./first-search-measurement.json";
import {
	BUNDLE_SIZE,
	CATALOG_LISTINGS,
	CATALOG_PRODUCTS,
	FIRST_SEARCH,
	LANDING_MEASURED_ON,
	LANDING_METRICS,
	LANDING_QUALITY_METRICS,
	LIST_LIMIT,
	QUALITY_NATURAL_QUERIES,
	QUALITY_SCORER,
} from "./landing-figures";
import measurement from "./live-measurement.json";
import relevance from "./relevance-measurement.json";

const here = dirname(fileURLToPath(import.meta.url)); // …/frontend/app/src/metrics
const repoRoot = join(here, "../../../..");
const repoFile = (path: string) => readFileSync(join(repoRoot, path), "utf8");
const readme = () => repoFile("README.md");

/** Total bytes of every file under `dir`, recursively. */
const dirBytes = (dir: string): number =>
	readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
		const path = join(dir, entry.name);
		return sum + (entry.isDirectory() ? dirBytes(path) : statSync(path).size);
	}, 0);

/** The whole number that `pattern` catches in a text of ours, such as "99,280". */
const numberIn = (text: string, pattern: RegExp): number =>
	Number(text.match(pattern)?.[1]?.replaceAll(",", ""));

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
	it("CATALOG_LISTINGS matches the committed signed bundle product_count", () => {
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
		expect(CATALOG_LISTINGS).toBe(meta.product_count);
	});

	// The page said "1 million products" while the list held 99,280 products in ten or
	// eleven versions each. NOTICE counts them, and a Python test counts NOTICE.
	it("CATALOG_PRODUCTS counts what those listings were made from", () => {
		const notice = repoFile("NOTICE");
		const ours = numberIn(notice, /([\d,]+) products were written/);
		const amazons = numberIn(notice, /built from ([\d,]+) listings/);
		expect(CATALOG_PRODUCTS).toBe(ours + amazons);
	});

	it("LIST_LIMIT is what the publisher says when a list is too big, on every page", () => {
		const limits = repoFile("backend/src/edgereco/catalog/browser_limits.py");
		expect(LIST_LIMIT).toBe(limits.match(/WHAT_FITS.*= "(.*)"/)?.[1]);
		for (const page of ["index.html", "public/llms.txt"]) {
			const text = repoFile(`frontend/app/${page}`).replace(/\s+/g, " ");
			expect(text, page).toContain(LIST_LIMIT);
		}
	});

	// It once read "2.2 MB" for a list of 1.5 MB, and later this test let 86 MB pass for
	// 79, because it allowed 10% either way.
	it("BUNDLE_SIZE is the committed bundle's size on disk", () => {
		const bytes = dirBytes(join(repoRoot, "backend/examples/catalog"));
		expect(BUNDLE_SIZE).toBe(`${Math.round(bytes / 1e6)} MB`);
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
	it("a first search's wait and downloads are medians of its own recording", () => {
		expect(firstSearch.target).toBe("https://edge-reco.com/");
		expect(firstSearch.waitMs.length).toBeGreaterThanOrEqual(5);
		expect(firstSearch.downloadMb).toHaveLength(firstSearch.waitMs.length);
		expect(firstSearch.visitMb).toHaveLength(firstSearch.waitMs.length);
		const seconds = median(firstSearch.waitMs) / 1000;
		const tens = Math.round(median(firstSearch.downloadMb) / 10);
		expect(FIRST_SEARCH.wait).toBe(Math.round(seconds));
		expect(FIRST_SEARCH.download).toBe(`${tens * 10} MB`);
		expect(FIRST_SEARCH.visit).toBe(
			`${Math.round(median(firstSearch.visitMb))} MB`,
		);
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

	// Numbers reach the page only from this module, where a test ties each one to what it
	// counts. "under 200 milliseconds" was once typed into the words, and nothing failed.
	it("no number is typed into the landing copy", () => {
		const notFigures = /\{\{\w+\}\}|\$0|\bF1@|out of 1 \(/g;
		for (const text of strings(landingCopy)) {
			expect(text.replace(notFigures, "")).not.toMatch(/\d/);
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
