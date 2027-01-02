// Every number on the front page.
//
// The store isn't running there, so nothing can be measured live. The times and
// sizes come from a RECORDED measurement of the deployed site instead:
// live-measurement.json, written by `pnpm run measure:live`
// (scripts/measure-live-boot.mjs), which opens https://edge-reco.com/ in a real
// Chromium and keeps every run. The figures below are the medians of those runs,
// worked out here, so nobody can type a time in by hand.
// landing-figures.test.ts works them out again from the raw runs.
//
// The CATALOG_* facts are tied to the committed signed bundle and checked the
// same way. The words live in the `landing` i18n namespace, which may carry no
// number with a unit of its own: values arrive only by interpolation.
//
// README.md deliberately carries no performance figures — landing-figures.test.ts
// fails if a hardcoded timing or heap claim reappears there.

import measurement from "./live-measurement.json";
import relevance from "./relevance-measurement.json";

const median = (xs: readonly number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	// Odd length: lo === hi. An empty list yields NaN, which no tile test accepts.
	const lo = s[Math.floor((s.length - 1) / 2)] ?? Number.NaN;
	const hi = s[Math.ceil((s.length - 1) / 2)] ?? Number.NaN;
	return (lo + hi) / 2;
};

const total = (parts: Readonly<Record<string, number>>): number =>
	Object.values(parts).reduce((sum, part) => sum + part, 0);

const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const percent = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;
const twoDecimals = (value: number): string => value.toFixed(2);

const OPENING_S = seconds(median(measurement.coldStartMs));
const RETURN_S = seconds(median(measurement.warmStartMs));
const FIRST_SEARCH_S = seconds(median(measurement.firstSearchMs));
const NEW_SEARCH_S = seconds(median(measurement.newSearchP50Ms));
const REPEAT_SEARCH_S = seconds(median(measurement.repeatSearchP50Ms));

/** The day the quoted measurement was taken (YYYY-MM-DD). */
export const LANDING_MEASURED_ON = measurement.measuredAt.slice(0, 10);
/** How many first visits (and as many return visits) the medians come from. */
export const MEASURED_RUNS = measurement.coldStartMs.length;
/** The browser the recording was made with. */
export const MEASURED_BROWSER = measurement.browser;

/** What a first visit downloads before the store opens. */
export const OPENING_DOWNLOAD = `${total(measurement.firstVisitDownloadMb).toFixed(1)} MB`;
/** What the first search downloads on top: the search model and a few product files. */
export const FIRST_SEARCH_DOWNLOAD = `${Math.round(total(measurement.firstSearchDownloadMb))} MB`;

/** Products in the committed demo catalog. Guarded against the signed bundle in tests. */
export const CATALOG_PRODUCTS = 1000000;
/** Products in the starter catalog, which Safari gets in a private window. Guarded too. */
export const STARTER_PRODUCTS = 504;
/** Categories the committed catalog is balanced across (see CLAUDE.md invariant). */
export const CATALOG_CATEGORIES = 12;
/**
 * On-disk size of the committed signed bundle (backend/examples/catalog).
 * Guarded against the bundle's real byte count in landing-figures.test.ts.
 */
export const BUNDLE_SIZE = "79.0 MB";

/** How the held-out questions were scored, and how many there were. */
export const QUALITY_SCORER = relevance.scorer;
export const QUALITY_NATURAL_QUERIES = relevance.natural.k10.queryCount;

/** Interpolation values for a figure's words (never the reserved `count`). */
type FigureVars = Readonly<Record<string, string | number>>;

export interface RepresentativeMetric {
	/** Stable key into the `landing` namespace: `metrics.<id>.{label,sub}`. */
	readonly id: string;
	readonly num: string;
	readonly unit?: string;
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
		num: `~${NEW_SEARCH_S}`,
		unit: "s",
		tone: "hot",
		vars: { repeat: `${REPEAT_SEARCH_S} s` },
	},
	{
		id: "opening",
		num: `~${OPENING_S}`,
		unit: "s",
		vars: { warm: `${RETURN_S} s` },
	},
];

export interface MeasuredFigure {
	/** Stable key into the `landing` namespace: `measured.<list>.<id>`. */
	readonly id: string;
	readonly value: string;
	readonly vars?: FigureVars;
}

/** Times and sizes, listed under "How we measured this". */
export const MEASURED_DETAILS: readonly MeasuredFigure[] = [
	{ id: "opening", value: `${OPENING_S} s` },
	{ id: "return", value: `${RETURN_S} s` },
	{ id: "firstSearch", value: `${FIRST_SEARCH_S} s` },
	{ id: "newSearch", value: `${NEW_SEARCH_S} s` },
	{ id: "repeatSearch", value: `${REPEAT_SEARCH_S} s` },
	{ id: "openingDownload", value: OPENING_DOWNLOAD },
	{ id: "firstSearchDownload", value: FIRST_SEARCH_DOWNLOAD },
	{ id: "wholeCatalog", value: BUNDLE_SIZE },
	{ id: "memory", value: `${Math.round(median(measurement.heapMb))} MB` },
	{ id: "serverCalls", value: "0" },
];

const { k10, k24 } = relevance.natural;

/** How good the results are, scored by `assay.ranking` (`trec_eval`). */
export const QUALITY_FIGURES: readonly MeasuredFigure[] = [
	{ id: "precision", value: percent(k10.precision), vars: { k: k10.k } },
	{
		id: "recall",
		value: percent(k24.recall),
		vars: {
			k: k24.k,
			most: percent(k24.oracleRecallCeiling),
			share: percent(k24.recall / k24.oracleRecallCeiling),
		},
	},
	{
		id: "f1",
		value: twoDecimals(k24.f1),
		vars: { k: k24.k, most: twoDecimals(k24.oracleF1Ceiling) },
	},
	{
		id: "ndcg",
		value: twoDecimals(k10.ndcg),
		vars: {
			k: k10.k,
			low: twoDecimals(k10.ndcgCiLow),
			high: twoDecimals(k10.ndcgCiHigh),
		},
	},
	{ id: "mrr", value: twoDecimals(k10.mrr) },
	{ id: "map", value: twoDecimals(k10.map) },
	{
		id: "negatives",
		value: `${relevance.negatives.fullDepthPages} of ${relevance.negatives.queryCount}`,
	},
];
