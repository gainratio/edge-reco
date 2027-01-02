import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import landingCopy from "../locales/en/landing.json";
import {
	BUNDLE_SIZE,
	CATALOG_PRODUCTS,
	FIRST_SEARCH_DOWNLOAD,
	LANDING_MEASURED_ON,
	LANDING_METRICS,
	MEASURED_BROWSER,
	MEASURED_RUNS,
	OPENING_DOWNLOAD,
	QUALITY_FIGURES,
	QUALITY_NATURAL_QUERIES,
	QUALITY_SCORER,
	SPEED_FIGURES,
	STARTER_PRODUCTS,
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

/** How many products a committed signed bundle says it holds. */
const productCount = (bundle: string): number => {
	const dir = join(repoRoot, "backend/examples", bundle);
	const latest = JSON.parse(readFileSync(join(dir, "latest"), "utf8")) as {
		manifest_hash: string;
	};
	const manifest = JSON.parse(
		readFileSync(join(dir, "manifest", latest.manifest_hash), "utf8"),
	) as {
		files: ReadonlyArray<{
			path: string;
			chunks: ReadonlyArray<{ hash: string }>;
		}>;
	};
	const meta = manifest.files.find((f) => f.path === "catalog_meta.json");
	if (!meta) throw new Error(`catalog_meta.json missing from ${bundle}`);
	const bytes = Buffer.concat(
		meta.chunks.map(({ hash }) =>
			zstdDecompressSync(readFileSync(join(dir, "chunk", hash))),
		),
	);
	return (JSON.parse(bytes.toString("utf8")) as { product_count: number })
		.product_count;
};

const byId = <T extends { readonly id: string }>(
	list: readonly T[],
	id: string,
): T => {
	const found = list.find((entry) => entry.id === id);
	if (!found) throw new Error(`no figure with id "${id}"`);
	return found;
};

/** Median of the raw runs, computed here rather than trusted from the source. */
const median = (xs: readonly number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	// Odd length: lo === hi. An empty list yields NaN, which no figure test accepts.
	const lo = s[Math.floor((s.length - 1) / 2)] ?? Number.NaN;
	const hi = s[Math.ceil((s.length - 1) / 2)] ?? Number.NaN;
	return (lo + hi) / 2;
};

const medianSeconds = (ms: readonly number[]): string =>
	(median(ms) / 1000).toFixed(1);

const total = (parts: Readonly<Record<string, number>>): number =>
	Object.values(parts).reduce((sum, part) => sum + part, 0);

/** Every string leaf of a nested i18n catalog. */
const strings = (node: unknown): string[] =>
	typeof node === "string"
		? [node]
		: Object.values(node as Record<string, unknown>).flatMap(strings);

// The front page says how many products the store holds, twice: all of them, and the
// starter list a private Safari window gets. Both are counted in the signed bundles
// this repository publishes, so neither can go stale unnoticed.
describe("catalog facts match the committed signed bundles", () => {
	it("CATALOG_PRODUCTS is the store's product count", () => {
		expect(CATALOG_PRODUCTS).toBe(productCount("catalog"));
	});

	it("STARTER_PRODUCTS is the starter list's product count", () => {
		expect(STARTER_PRODUCTS).toBe(productCount("catalog-starter"));
	});

	// BUNDLE_SIZE was once unguarded and drifted ~45% high without anything failing.
	// Measure the bundle instead of trusting the string.
	it("BUNDLE_SIZE matches the committed bundle's size on disk", () => {
		const measuredMb =
			dirBytes(join(repoRoot, "backend/examples/catalog")) / 1e6;
		const claimedMb = Number.parseFloat(BUNDLE_SIZE); // "1.5 MB" -> 1.5
		const drift = Math.abs(claimedMb - measuredMb) / measuredMb;
		expect(drift).toBeLessThanOrEqual(BUNDLE_SIZE_TOLERANCE);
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

	it("the landing copy hardcodes no timing or size of its own", () => {
		// Numbers reach the page only through interpolation from this module.
		const unitClaim = /\d+(\.\d+)?\s?(ms|s|seconds?|MB|MiB)\b/;
		for (const text of strings(landingCopy)) {
			expect(text).not.toMatch(unitClaim);
		}
	});
});

// The landing once said "~1.2 s" to first results. A real first visit to the live
// site took over twice that, because the number came from a local run with the
// model on localhost. Now every time and size is computed from live-measurement.json
// (written by `pnpm run measure:live` against the deployed site), and these tests
// work each one out again from the raw runs.
describe("times and sizes quote the recorded live measurement", () => {
	/** Every list of raw runs in the recording, by the figure that quotes it. */
	const TIMED = {
		opening: measurement.openingMs,
		return: measurement.returnMs,
		firstSearch: measurement.firstSearchMs,
		newSearch: measurement.newSearchMs,
		repeatSearch: measurement.repeatSearchMs,
	} as const;

	it("the recording is five or more visits of each kind to the live site", () => {
		expect(measurement.target).toBe("https://edge-reco.com/");
		expect(MEASURED_RUNS).toBeGreaterThanOrEqual(5);
		for (const runs of [...Object.values(TIMED), measurement.heapMb]) {
			expect(runs).toHaveLength(MEASURED_RUNS);
		}
	});

	it.each(Object.entries(TIMED))(
		"%s: the median of the recorded runs",
		(id, runs) => {
			expect(byId(SPEED_FIGURES, id).value).toBe(`${medianSeconds(runs)} s`);
		},
	);

	it("the tiles show the same medians", () => {
		const newSearch = byId(LANDING_METRICS, "newSearch");
		expect(newSearch.num).toBe(medianSeconds(measurement.newSearchMs));
		expect(newSearch.vars?.first).toBe(
			medianSeconds(measurement.firstSearchMs),
		);
		const opening = byId(LANDING_METRICS, "opening");
		expect(opening.num).toBe(medianSeconds(measurement.openingMs));
		expect(opening.vars?.again).toBe(medianSeconds(measurement.returnMs));
	});

	it("the downloads add up every part the recording names", () => {
		expect(OPENING_DOWNLOAD).toBe(
			`${total(measurement.openingDownloadMb).toFixed(1)} MB`,
		);
		expect(FIRST_SEARCH_DOWNLOAD).toBe(
			`${Math.round(total(measurement.firstSearchDownloadMb))} MB`,
		);
	});

	it("the memory figure is the median reading", () => {
		expect(byId(SPEED_FIGURES, "memory").value).toBe(
			`${Math.round(median(measurement.heapMb))} MB`,
		);
	});

	// The page says that what shoppers type and click is never sent to a server.
	it("no request in the recording told a server what was typed", () => {
		expect(measurement.askedAServer).toBe(0);
		expect(byId(SPEED_FIGURES, "serverCalls").value).toBe("0");
	});

	it("the page names the day and the browser of the recording", () => {
		const day = new Date(LANDING_MEASURED_ON);
		const age = new Date(measurement.measuredAt).getTime() - day.getTime();
		expect(LANDING_MEASURED_ON).toMatch(/^[A-Z][a-z]+ \d{1,2}, 20\d\d$/);
		expect(Math.abs(age)).toBeLessThan(2 * 24 * 60 * 60 * 1000);
		expect(MEASURED_BROWSER).toBe(measurement.browser);
	});
});

describe("quality figures quote the recorded relevance measurement", () => {
	const { k10, k24 } = relevance.natural;
	const percent = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;

	it("names the scorer and how many questions were asked", () => {
		expect(QUALITY_SCORER).toBe(relevance.scorer);
		expect(QUALITY_SCORER).toContain("assay-engine");
		expect(QUALITY_NATURAL_QUERIES).toBe(k10.queryCount);
	});

	it.each([
		["precision", percent(k10.precision)],
		["recall", percent(k24.recall)],
		["f1", k24.f1.toFixed(2)],
		["ndcg", k10.ndcg.toFixed(2)],
		["mrr", k10.mrr.toFixed(2)],
		["map", k10.map.toFixed(2)],
		["negatives", String(relevance.negatives.fullDepthPages)],
	])("%s is %s", (id, value) => {
		expect(byId(QUALITY_FIGURES, id).value).toBe(value);
	});

	it("says the most that recall and F1 could be", () => {
		expect(byId(QUALITY_FIGURES, "recall").vars).toEqual({
			k: k24.k,
			most: percent(k24.oracleRecallCeiling),
			share: percent(k24.recall / k24.oracleRecallCeiling),
		});
		expect(byId(QUALITY_FIGURES, "f1").vars).toEqual({
			k: k24.k,
			most: k24.oracleF1Ceiling.toFixed(2),
		});
	});

	it("says how sure the nDCG is", () => {
		expect(byId(QUALITY_FIGURES, "ndcg").vars).toEqual({
			k: k10.k,
			low: k10.ndcgCiLow.toFixed(2),
			high: k10.ndcgCiHigh.toFixed(2),
		});
	});
});
