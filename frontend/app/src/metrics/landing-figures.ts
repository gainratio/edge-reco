// Figures for the pre-boot Landing page.
//
// The engine isn't running on the landing, so the performance figures can't be
// measured live there. Instead they quote a RECORDED measurement of the deployed
// site: live-measurement.json, written by `pnpm run measure:live`
// (scripts/measure-live-boot.mjs), which drives real headed Chromium against
// https://edge-reco.com/ — cold runs in a brand-new profile, warm runs in a
// reused one — and stores every raw run. Each of them is the median of those
// runs, computed here, so no timing or heap figure can be typed in by hand.
// landing-figures.test.ts recomputes every one from the raw runs. A new shopper's
// first search has a recording of its own, first-search-measurement.json, written by
// `pnpm run measure:first-search`.
//
// The CATALOG_* facts are tied to the committed signed bundle and to NOTICE, and
// guarded the same way. The words live in the `landing` i18n namespace, which may hold
// no number of its own: values arrive only by interpolation.
//
// README.md deliberately carries no performance figures — landing-figures.test.ts
// fails if a hardcoded timing or heap claim reappears there.

import firstSearch from "./first-search-measurement.json";
import measurement from "./live-measurement.json";
import relevance from "./relevance-measurement.json";

const median = (xs: readonly number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	// Odd length: lo === hi. An empty list yields NaN, which no tile test accepts.
	const lo = s[Math.floor((s.length - 1) / 2)] ?? Number.NaN;
	const hi = s[Math.ceil((s.length - 1) / 2)] ?? Number.NaN;
	return (lo + hi) / 2;
};

const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const pct = (ratio: number): string => `${(ratio * 100).toFixed(1)}`;
const dec2 = (value: number): string => value.toFixed(2);

/** A day the way people write it: "November 15, 2026". */
export const longDate = (iso: string): string =>
	new Date(iso).toLocaleDateString("en-US", {
		dateStyle: "long",
		timeZone: "UTC",
	});

/** The day the quoted measurement was taken (YYYY-MM-DD), shown on the band. */
export const LANDING_MEASURED_ON = measurement.measuredAt.slice(0, 10);

/** Assay IR scorer provenance string shown on the search-quality band. */
export const QUALITY_SCORER = relevance.scorer;
export const QUALITY_NATURAL_QUERIES = relevance.natural.k10.queryCount;

/**
 * What a new shopper's first search takes. Its download differs by a few MB from search to
 * search, so it is rounded to tens. `visit` is everything from opening the store on.
 */
export const FIRST_SEARCH = {
	wait: Math.round(median(firstSearch.waitMs) / 1000),
	download: `${Math.round(median(firstSearch.downloadMb) / 10) * 10} MB`,
	visit: `${Math.round(median(firstSearch.visitMb))} MB`,
} as const;

/** What the demo store can show: many of them are versions of one product. */
export const CATALOG_LISTINGS = 1_000_000;
/** The products those listings were made from, as NOTICE counts them. */
export const CATALOG_PRODUCTS = 100_000;
/** The size of the demo store's list (backend/examples/catalog) on a web host. */
export const BUNDLE_SIZE = "79 MB";
/** How many products a store holds: WHAT_FITS of the publisher, in its words. */
export const LIST_LIMIT =
	"about 700,000 products with short descriptions, or a million without";

export interface RepresentativeMetric {
	/** Stable key into the `landing` namespace: `measured.<list>.<id>`. */
	id: string;
	num: string;
	unit?: string;
	/** Interpolation values for the figure's words (never reserved `count`). */
	vars?: Record<string, string | number>;
}

/** Medians of the two recordings, listed with their dates under "What we measured". */
export const LANDING_METRICS: readonly RepresentativeMetric[] = [
	{
		id: "coldStart",
		num: `~${seconds(median(measurement.coldStartMs))}`,
		unit: "s",
		vars: { warm: `${seconds(median(measurement.warmStartMs))} s` },
	},
	{
		id: "firstSearch",
		num: `~${seconds(median(firstSearch.waitMs))}`,
		unit: "s",
		vars: {
			visitors: firstSearch.waitMs.length,
			download: FIRST_SEARCH.download,
			date: longDate(firstSearch.measuredAt),
		},
	},
	{
		id: "latency",
		num: `~${Math.round(median(measurement.searchP50Ms))}`,
		unit: "ms",
	},
	{
		id: "heap",
		num: `~${Math.round(median(measurement.heapMb))}`,
		unit: "MB",
	},
];

/** Six IR quality figures scored by `assay.ranking` (`trec_eval`) over the held-out golden set. */
export const LANDING_QUALITY_METRICS: readonly RepresentativeMetric[] = [
	{
		id: "precision",
		num: pct(relevance.natural.k10.precision),
		unit: "%",
		vars: {
			k: relevance.natural.k10.k,
			p24: `${pct(relevance.natural.k24.precision)}%`,
			k24: relevance.natural.k24.k,
		},
	},
	{
		id: "recall",
		num: pct(
			relevance.natural.k24.recall / relevance.natural.k24.oracleRecallCeiling,
		),
		unit: "%",
		vars: {
			k24: relevance.natural.k24.k,
			r24: `${pct(relevance.natural.k24.recall)}%`,
			ceiling: `${pct(relevance.natural.k24.oracleRecallCeiling)}%`,
		},
	},
	{
		id: "f1",
		num: dec2(relevance.natural.k24.f1),
		vars: {
			k24: relevance.natural.k24.k,
			shareOfCeiling: `${pct(relevance.natural.k24.f1 / relevance.natural.k24.oracleF1Ceiling)}%`,
			ceiling: dec2(relevance.natural.k24.oracleF1Ceiling),
		},
	},
	{
		id: "ndcg",
		num: dec2(relevance.natural.k10.ndcg),
		vars: {
			k: relevance.natural.k10.k,
			ciLow: dec2(relevance.natural.k10.ndcgCiLow),
			ciHigh: dec2(relevance.natural.k10.ndcgCiHigh),
		},
	},
	{
		id: "mrr",
		num: dec2(relevance.natural.k10.mrr),
		vars: {
			map: dec2(relevance.natural.k10.map),
		},
	},
	{
		id: "negatives",
		num: `${relevance.negatives.fullDepthPages}/${relevance.negatives.queryCount}`,
		vars: {
			empty: relevance.negatives.emptyPositivePages,
		},
	},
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
