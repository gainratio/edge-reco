// How long a new shopper waits for the first search, and how much a new shopper downloads.
//
//   cd frontend/app && pnpm run measure:first-search
//
// Each run is a new visitor: an empty browser profile, the demo store opened, and the
// search the front page shows. The wait runs from the last key to the products on the
// screen. The search's download is everything fetched from then until the network is
// quiet, and the visit's is everything since the page opened. The front page takes its
// numbers from the file this writes.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { LANDING_EXAMPLE } from "../src/components/landingExample.ts";

const TARGET = "https://edge-reco.com/";
const RUNS = 5;
const OUT = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/metrics/first-search-measurement.json",
);
/** The button that opens the store. The second name is the one before 2027. */
const LAUNCH = /^(Try it in the demo store|▶ Launch the live demo)$/;
/** How long nothing may arrive before a download counts as finished. */
const QUIET_MS = 1500;

const round1 = (x) => Math.round(x * 10) / 10;

/** Adds up everything a browser downloads, its workers included. */
function countDownloads(context) {
	const seen = { bytes: 0 };
	context.on("requestfinished", async (request) => {
		const sizes = await request.sizes().catch(() => null);
		seen.bytes += sizes?.responseBodySize ?? 0;
	});
	return seen;
}

/** The count once nothing new has arrived for a while. */
async function settled(seen) {
	let before = -1;
	while (before !== seen.bytes) {
		before = seen.bytes;
		await delay(QUIET_MS);
	}
	return seen.bytes;
}

/**
 * Milliseconds from the last key to the first frame that shows the results. The store
 * names the search in `.results-cue` in the same frame as its products. The page holds
 * the clock itself, because Playwright only looks every half second.
 */
async function timeSearch(page, words) {
	await page.evaluate((typed) => {
		window.__wait = new Promise((resolve) => {
			const start = () => {
				const started = performance.now();
				const look = () =>
					document.querySelector(".results-cue")?.textContent.includes(typed)
						? resolve(performance.now() - started)
						: requestAnimationFrame(look);
				look();
			};
			addEventListener("input", start, { capture: true, once: true });
		});
	}, words);
	await page.getByRole("searchbox").fill(words);
	return page.evaluate(() => window.__wait);
}

async function newVisitor() {
	const profile = mkdtempSync(join(tmpdir(), "edgereco-first-search-"));
	const context = await chromium.launchPersistentContext(profile, {
		viewport: { width: 1280, height: 900 },
	});
	try {
		const downloads = countDownloads(context);
		const page = await context.newPage();
		await page.goto(TARGET);
		await page.getByRole("button", { name: LAUNCH }).click();
		await page.locator("main article.card").first().waitFor();
		const opened = await settled(downloads);
		const waitMs = await timeSearch(page, LANDING_EXAMPLE.query);
		const visitMb = (await settled(downloads)) / 1e6;
		const downloadMb = visitMb - opened / 1e6;
		const version = context.browser().version();
		return { waitMs, downloadMb, visitMb, version };
	} finally {
		await context.close();
		rmSync(profile, { recursive: true, force: true });
	}
}

const build = await (await fetch(new URL("/build.json", TARGET))).json();
const visitors = [];
for (let i = 0; i < RUNS; i++) visitors.push(await newVisitor());

const record = {
	schema: "edgereco.first-search/v1",
	measuredAt: new Date().toISOString(),
	target: TARGET,
	deployedCommit: build.commit,
	browser: `Chromium ${visitors[0].version}, headless, a new profile per run`,
	machine: `${platform()} ${arch()}, unthrottled network`,
	command: "cd frontend/app && pnpm run measure:first-search",
	searched: LANDING_EXAMPLE.query,
	waitMs: visitors.map(({ waitMs }) => Math.round(waitMs)),
	downloadMb: visitors.map(({ downloadMb }) => round1(downloadMb)),
	visitMb: visitors.map(({ visitMb }) => round1(visitMb)),
};
writeFileSync(OUT, `${JSON.stringify(record, null, "\t")}\n`);
console.log(
	`waits ${record.waitMs} ms, search ${record.downloadMb} MB, visit ${record.visitMb} MB -> ${OUT}`,
);
