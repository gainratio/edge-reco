// Draws the picture a shared link shows: the front page's own headline, in the front
// page's own styles. The output is COMMITTED to public/, like the icons. Re-run when
// the headline changes: `pnpm -F frontend gen-og-card`, on a Mac, which has the font.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const APP = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(APP, "public/og-card.png");
const SIZE = { width: 1200, height: 630 }; // the size index.html promises

const read = (path) => readFileSync(join(APP, path), "utf8");
const { hero, tag } = JSON.parse(read("src/locales/en/landing.json"));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: SIZE });
await page.setContent(`
	<style>
		${read("src/index.css")}
		body {
			display: grid;
			align-content: space-between;
			height: 100vh;
			padding: 64px 84px 56px;
			border-top: 12px solid var(--signal);
		}
		body::before { display: none; }
		.wordmark__name { font-size: 54px; }
		h1.section-head__title { margin: 0; font-size: 92px; }
		h1 em { white-space: nowrap; }
		p { margin: 0; font-size: 34px; }
	</style>
	<div class="wordmark__name">EdgeReco<span class="wordmark__dot">.</span></div>
	<h1 class="section-head__title">
		${hero.titleLead} <em>${hero.titleAccent}</em>${hero.titleTrail}
	</h1>
	<p>${tag} · edge-reco.com</p>
`);
await page.screenshot({ path: OUT });
await browser.close();
process.stdout.write(`>> ${OUT} (${SIZE.width}x${SIZE.height})\n`);
