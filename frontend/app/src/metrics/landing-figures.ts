// Every number on the front page.
//
// The store isn't running there, so nothing can be timed while you look. The times
// and sizes come from a RECORDED measurement of the deployed site instead:
// live-measurement.json, written by `pnpm run measure:live`
// (scripts/measure-live-boot.mjs), which opens https://edge-reco.com/ in a real
// Chromium and keeps every run. The times below are the medians of those runs,
// worked out here, so nobody can type one in by hand.
// landing-figures.test.ts works them out again from the raw runs.
//
// The catalog facts are tied to the committed signed bundles and checked the same
// way. The words live in the `landing` i18n namespace, which may carry no number
// with a unit of its own: values arrive only by interpolation.
//
// README.md deliberately carries no performance figures — landing-figures.test.ts
// fails if a hardcoded timing or heap claim reappears there.

import measurement from "./live-measurement.json";
import relevance from "./relevance-measurement.json";

const median = (xs: readonly number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	// Odd length: lo === hi. An empty list yields NaN, which no figure test accepts.
	const lo = s[Math.floor((s.length - 1) / 2)] ?? Number.NaN;
	const hi = s[Math.ceil((s.length - 1) / 2)] ?? Number.NaN;
	return (lo + hi) / 2;
};

const total = (parts: Readonly<Record<string, number>>): number =>
	Object.values(parts).reduce((sum, part) => sum + part, 0);

const medianSeconds = (ms: readonly number[]): string =>
	(median(ms) / 1000).toFixed(1);
const pct = (ratio: number): string => `${(ratio * 100).toFixed(1)}`;
const dec2 = (value: number): string => value.toFixed(2);

const OPENING_S = medianSeconds(measurement.openingMs);
const RETURN_S = medianSeconds(measurement.returnMs);
const FIRST_SEARCH_S = medianSeconds(measurement.firstSearchMs);
const NEW_SEARCH_S = medianSeconds(measurement.newSearchMs);
const REPEAT_SEARCH_S = medianSeconds(measurement.repeatSearchMs);

/** The day of the recording, as the clock showed it where it was made. */
export const LANDING_MEASURED_ON = new Date(
	measurement.measuredAt,
).toLocaleDateString("en-US", {
	dateStyle: "long",
	timeZone: "America/Los_Angeles",
});
/** How many first visits, and as many return visits, the medians come from. */
export const MEASURED_RUNS = measurement.openingMs.length;
/** The browser the recording was made with. */
export const MEASURED_BROWSER = measurement.browser;

/** What a first visit downloads to open the store. */
export const OPENING_DOWNLOAD = `${total(measurement.openingDownloadMb).toFixed(1)} MB`;
/** What the first search downloads on top: the search model and some product files. */
export const FIRST_SEARCH_DOWNLOAD = `${Math.round(total(measurement.firstSearchDownloadMb))} MB`;

/** Products in the committed demo catalog. Guarded against the signed bundle in tests. */
export const CATALOG_PRODUCTS = 1000000;
/** Products in the starter list, which a private Safari window gets. Guarded too. */
export const STARTER_PRODUCTS = 504;
/** Categories the committed catalog is balanced across (see CLAUDE.md invariant). */
export const CATALOG_CATEGORIES = 12;
/**
 * On-disk size of the committed signed bundle (backend/examples/catalog).
 * Guarded against the bundle's real byte count in landing-figures.test.ts.
 */
export const BUNDLE_SIZE = "79.0 MB";

/** What scored the search results, and how many everyday questions were asked. */
export const QUALITY_SCORER = relevance.scorer;
export const QUALITY_NATURAL_QUERIES = relevance.natural.k10.queryCount;

/** Interpolation values for a figure's words (never the reserved `count`). */
type FigureVars = Readonly<Record<string, string | number>>;

export interface RepresentativeMetric {
	/** Stable key into the `landing` namespace: `metrics.<id>.{label,sub}`. */
	readonly id: string;
	readonly num: string;
	readonly tone?: "hot" | "pos";
	readonly vars?: FigureVars;
}

/** The four figures a visitor sees without opening anything. */
export const LANDING_METRICS: readonly RepresentativeMetric[] = [
	{ id: "cost", num: "$0", tone: "pos" },
	{
		id: "catalog",
		num: CATALOG_PRODUCTS.toLocaleString("en-US"),
		vars: { categories: CATALOG_CATEGORIES },
	},
	{
		id: "newSearch",
		num: NEW_SEARCH_S,
		tone: "hot",
		vars: { first: FIRST_SEARCH_S },
	},
	{ id: "opening", num: OPENING_S, vars: { again: RETURN_S } },
];

export interface MeasuredFigure {
	/** Stable key into the `landing` namespace: `measured.<list>.<id>`. */
	readonly id: string;
	readonly value: string;
	readonly vars?: FigureVars;
}

/** Times and sizes, listed under "How we measured this". */
export const SPEED_FIGURES: readonly MeasuredFigure[] = [
	{ id: "opening", value: `${OPENING_S} s` },
	{ id: "return", value: `${RETURN_S} s` },
	{ id: "firstSearch", value: `${FIRST_SEARCH_S} s` },
	{ id: "newSearch", value: `${NEW_SEARCH_S} s` },
	{ id: "repeatSearch", value: `${REPEAT_SEARCH_S} s` },
	{ id: "openingDownload", value: OPENING_DOWNLOAD },
	{ id: "firstSearchDownload", value: FIRST_SEARCH_DOWNLOAD },
	{ id: "wholeCatalog", value: BUNDLE_SIZE },
	{ id: "memory", value: `${Math.round(median(measurement.heapMb))} MB` },
	{ id: "serverCalls", value: String(measurement.askedAServer) },
];

export interface StorefrontQualitySummary {
	readonly k10: number;
	readonly k24: number;
	readonly queryCount: number;
	readonly scorer: string;
	readonly precision10: string;
	readonly precision24: string;
	readonly recall24: string;
	readonly recallCeiling24: string;
	readonly recallShareOfCeiling: string;
	readonly f1At24: string;
	readonly f1Ceiling24: string;
	readonly f1ShareOfCeiling: string;
	readonly ndcg10: string;
	readonly ndcgCiLow: string;
	readonly ndcgCiHigh: string;
	readonly mrr10: string;
	readonly map10: string;
	readonly negativeFalsePositives: string;
}

/** Single-source Assay (`trec_eval`) IR summary shared with the booted Storefront. */
export const STOREFRONT_QUALITY_SUMMARY: StorefrontQualitySummary = {
	k10: relevance.natural.k10.k,
	k24: relevance.natural.k24.k,
	queryCount: relevance.natural.k10.queryCount,
	scorer: relevance.scorer,
	precision10: `${pct(relevance.natural.k10.precision)}%`,
	precision24: `${pct(relevance.natural.k24.precision)}%`,
	recall24: `${pct(relevance.natural.k24.recall)}%`,
	recallCeiling24: `${pct(relevance.natural.k24.oracleRecallCeiling)}%`,
	recallShareOfCeiling: `${pct(relevance.natural.k24.recall / relevance.natural.k24.oracleRecallCeiling)}%`,
	f1At24: dec2(relevance.natural.k24.f1),
	f1Ceiling24: dec2(relevance.natural.k24.oracleF1Ceiling),
	f1ShareOfCeiling: `${pct(relevance.natural.k24.f1 / relevance.natural.k24.oracleF1Ceiling)}%`,
	ndcg10: dec2(relevance.natural.k10.ndcg),
	ndcgCiLow: dec2(relevance.natural.k10.ndcgCiLow),
	ndcgCiHigh: dec2(relevance.natural.k10.ndcgCiHigh),
	mrr10: dec2(relevance.natural.k10.mrr),
	map10: dec2(relevance.natural.k10.map),
	negativeFalsePositives: `${relevance.negatives.fullDepthPages}/${relevance.negatives.queryCount}`,
};

const quality = STOREFRONT_QUALITY_SUMMARY;

/** How good the results are, listed under "How we measured this". */
export const QUALITY_FIGURES: readonly MeasuredFigure[] = [
	{ id: "precision", value: quality.precision10, vars: { k: quality.k10 } },
	{
		id: "recall",
		value: quality.recall24,
		vars: {
			k: quality.k24,
			most: quality.recallCeiling24,
			share: quality.recallShareOfCeiling,
		},
	},
	{
		id: "f1",
		value: quality.f1At24,
		vars: { k: quality.k24, most: quality.f1Ceiling24 },
	},
	{
		id: "ndcg",
		value: quality.ndcg10,
		vars: {
			k: quality.k10,
			low: quality.ndcgCiLow,
			high: quality.ndcgCiHigh,
		},
	},
	{ id: "mrr", value: quality.mrr10 },
	{ id: "map", value: quality.map10 },
	{
		id: "negatives",
		value: String(relevance.negatives.fullDepthPages),
		vars: { asked: relevance.negatives.queryCount },
	},
];
