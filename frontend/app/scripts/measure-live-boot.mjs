// Time the live store the way a visitor would with a stopwatch, and record it.
//
//   cd frontend/app && pnpm run measure:live            # five first and five return visits
//   MEASURE_RUNS=3 MEASURE_TARGET=https://… pnpm run measure:live
//
// First visit: a brand-new browser profile. Click the button that opens the store,
// wait for the first products, then make ten searches nobody made before. The first
// of those also downloads the search model, so it is recorded on its own.
// Return visit: a profile that made the same visit before, with the browser closed in
// between, so nothing is held in memory.
//
// Every time runs from the click or the last key to the products on the screen. The
// output file is the ONLY place the front page takes its times and sizes from;
// landing-figures.test.ts works every figure out again from it.
//
// Run it on a quiet machine: another program working hard in the background makes
// every number worse.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, loadavg, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const TARGET = process.env.MEASURE_TARGET ?? "https://edge-reco.com/";
const RUNS = Number(process.env.MEASURE_RUNS ?? 5);
const OUT = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/metrics/live-measurement.json",
);
/** The button that opens the store. The second name is the one before 2027. */
const LAUNCH = /^(Try it: search|▶ Launch the live demo)/;
const CARD = "main .grid-section article.card";
/** How long the network must stay quiet before a download total is read. */
const QUIET_MS = 1500;
const SEARCHES = [
	"wireless bluetooth headphones",
	"running shoes men",
	"stainless steel water bottle",
	"noise cancelling earbuds",
	"lightweight travel backpack",
	"cotton summer dress",
	"mechanical gaming keyboard",
	"organic skin moisturizer",
	"smart fitness watch",
	"nonstick cooking pan",
];

const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Which part of a visit a URL belongs to. */
function part(url) {
	const path = new URL(url).pathname;
	if (path.startsWith("/models/")) return "searchModel";
	if (path.startsWith("/ort/")) return "modelRuntime";
	if (path.startsWith("/assets/")) return "appCode";
	if (/\/(latest|manifest|chunk)\b/.test(path)) return "productList";
	return "other";
}

/** Could this request tell a server what the shopper is looking for? */
function asksAServer(request) {
	const url = new URL(request.url());
	const address = decodeURIComponent(url.pathname + url.search);
	return (
		url.origin !== new URL(TARGET).origin ||
		request.method() !== "GET" ||
		SEARCHES.some((words) => address.includes(words))
	);
}

/** Everything one browser sends and receives, workers included. */
function watchNetwork(context) {
	const seen = { bytes: {}, askedAServer: 0 };
	context.on("request", (request) => {
		if (/^https?:/.test(request.url()) && asksAServer(request)) {
			seen.askedAServer += 1;
		}
	});
	context.on("requestfinished", async (request) => {
		const sizes = await request.sizes().catch(() => null);
		if (!sizes) return;
		const key = part(request.url());
		seen.bytes[key] = (seen.bytes[key] ?? 0) + sizes.responseBodySize;
	});
	return seen;
}

const total = (bytes) => Object.values(bytes).reduce((a, b) => a + b, 0);

/** The byte counts once nothing new has finished downloading. */
async function settled(bytes) {
	let seen = -1;
	while (seen !== total(bytes)) {
		seen = total(bytes);
		await delay(QUIET_MS);
	}
	return { ...bytes };
}

const since = (now, before) =>
	Object.fromEntries(
		Object.entries(now).map(([k, v]) => [k, v - (before[k] ?? 0)]),
	);

const openBrowser = (profile) =>
	chromium.launchPersistentContext(profile, {
		headless: process.env.MEASURE_HEADED !== "1",
		viewport: { width: 1280, height: 900 },
	});

/**
 * Milliseconds from `event` (the click, or the last key) to the first frame that shows
 * an element matching `selector` with `text` in it. The page itself holds the clock:
 * Playwright looks only every half second, which would be most of a search.
 */
async function timed(page, { event, selector, text = "" }, act) {
	await page.evaluate(
		([name, css, words]) => {
			const shown = () =>
				[...document.querySelectorAll(css)].some((element) =>
					element.textContent.includes(words),
				);
			window.__timed = new Promise((resolve) => {
				const start = () => {
					const started = performance.now();
					const look = () =>
						shown()
							? resolve(performance.now() - started)
							: requestAnimationFrame(look);
					look();
				};
				addEventListener(name, start, { capture: true, once: true });
			});
		},
		[event, selector, text],
	);
	await act();
	return page.evaluate(() => window.__timed);
}

async function openStore(context) {
	const page = await context.newPage();
	await page.goto(TARGET);
	const button = page.getByRole("button", { name: LAUNCH });
	await button.waitFor();
	const ms = await timed(page, { event: "click", selector: CARD }, () =>
		button.click(),
	);
	return { page, ms };
}

/** The store names the search in `.results-cue` in the same frame as its products. */
const search = (page, words) =>
	timed(page, { event: "input", selector: ".results-cue", text: words }, () =>
		page.getByRole("searchbox").fill(words),
	);

async function medianSearch(page, searches) {
	const times = [];
	for (const words of searches) times.push(await search(page, words));
	return median(times);
}

async function withProfile(run) {
	const profile = mkdtempSync(join(tmpdir(), "edgereco-visit-"));
	try {
		return await run(profile);
	} finally {
		rmSync(profile, { recursive: true, force: true });
	}
}

const firstVisit = () =>
	withProfile(async (profile) => {
		const context = await openBrowser(profile);
		const network = watchNetwork(context);
		const { page, ms: openingMs } = await openStore(context);
		const opening = await settled(network.bytes);
		const [first, ...others] = SEARCHES;
		const firstSearchMs = await search(page, first);
		const firstSearch = since(await settled(network.bytes), opening);
		const newSearchMs = await medianSearch(page, others);
		await context.close();
		const { askedAServer } = network;
		return {
			openingMs,
			opening,
			firstSearchMs,
			firstSearch,
			newSearchMs,
			askedAServer,
		};
	});

async function returnVisit(profile) {
	const context = await openBrowser(profile);
	const network = watchNetwork(context);
	const { page, ms: returnMs } = await openStore(context);
	const repeatSearchMs = await medianSearch(page, SEARCHES);
	const heapMb = await page.evaluate(() => window.__edgeprocMetrics.heapMb);
	const version = context.browser()?.version() ?? "";
	await context.close();
	const { askedAServer } = network;
	return { returnMs, repeatSearchMs, heapMb, version, askedAServer };
}

const returnVisits = () =>
	withProfile(async (profile) => {
		await returnVisit(profile); // the visit before: nothing of it is recorded
		const visits = [];
		for (let i = 0; i < RUNS; i++) visits.push(await returnVisit(profile));
		return visits;
	});

const round1 = (x) => Math.round(x * 10) / 10;
const list = (visits, key) => visits.map((visit) => round1(visit[key]));
const toMb = (bytes) =>
	Object.fromEntries(
		Object.entries(bytes).map(([k, v]) => [k, round1(v / 1e6)]),
	);

const build = await (await fetch(new URL("/build.json", TARGET))).json();
const startLoad = loadavg()[0];
const first = [];
for (let i = 0; i < RUNS; i++) first.push(await firstVisit());
const back = await returnVisits();

const record = {
	schema: "edgereco.live-measurement/v2",
	measuredAt: new Date().toISOString(),
	target: TARGET,
	deployedCommit: build.commit,
	browser: `Chromium ${back[0].version}`,
	machine: `${platform()} ${arch()}, unthrottled network`,
	machineLoad: [round1(startLoad), round1(loadavg()[0])],
	command: "cd frontend/app && pnpm run measure:live",
	openingMs: list(first, "openingMs"),
	returnMs: list(back, "returnMs"),
	firstSearchMs: list(first, "firstSearchMs"),
	newSearchMs: list(first, "newSearchMs"),
	repeatSearchMs: list(back, "repeatSearchMs"),
	heapMb: list(back, "heapMb"),
	openingDownloadMb: toMb(first[0].opening),
	firstSearchDownloadMb: toMb(first[0].firstSearch),
	askedAServer: [...first, ...back].reduce((n, v) => n + v.askedAServer, 0),
};
writeFileSync(OUT, `${JSON.stringify(record, null, "\t")}\n`);
console.log(
	`opening ${median(record.openingMs)} ms, new search ${median(record.newSearchMs)} ms -> ${OUT}`,
);
