import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST_DIR = process.env.PRODUCTION_ARTIFACT_DIR
	? resolve(APP_DIR, process.env.PRODUCTION_ARTIFACT_DIR)
	: undefined;

const ROUTES = [
	{ path: "/", file: "index.html" },
	{ path: "/edgeproc", file: "edgeproc.html" },
	{ path: "/github", file: "github.html" },
	{ path: "/faq", file: "faq.html" },
	{ path: "/on-device-search", file: "on-device-search.html" },
];

const SOCIAL_ROUTES = ROUTES.filter(({ path }) => path !== "/");

// /github is the only page whose job is to hand crawlers a path to every
// repository. Google had zero pages indexed for five of these eight because
// nothing on the open web linked to them — a sitemap alone does not carry
// authority, an <a href> does. Pin the full set so a future edit cannot quietly
// drop one back into invisibility.
const PUBLIC_REPOS = [
	"edge-reco",
	"edge-proc",
	"edgeproc-core",
	"aml-filter",
	"privacy-core",
	"assay",
	"almamesh",
	"ci",
];
/**
 * ONE sentence says what EdgeReco is, word for word, wherever a stranger may meet it
 * first: a search result, a shared link, an AI assistant, a browser without JavaScript.
 */
const WHAT_IT_IS =
	"A product search for online stores that runs in the shopper's own browser, so there is no charge per search.";

/** Where a stranger reads about EdgeReco first. */
const OUR_TEXTS = {
	"front page": "src/locales/en/landing.json",
	"text without JavaScript": "index.html",
	"llms.txt": "public/llms.txt",
	"/faq": "public/faq.html",
	"/on-device-search": "public/on-device-search.html",
	"/github": "public/github.html",
	"README.md": "../../README.md",
};

/**
 * Where clicks go, word for word, in every text that speaks of it. Two pages once said
 * "never sent to a server" while two others told stores to push them to one.
 */
const WHERE_CLICKS_GO =
	"This demo sends nothing. A store that uses EdgeReco can choose to send clicks to its own server.";
const SHOPPER_DATA =
	/click|interaction|activity|behavio|shoppers type|user data/iu;
const SENDING = /\b(?:sen[dt]s?|push\w*|upload\w*|leaves?|server)\b/iu;

/** gainratio is canonical for every public repo, `ci` included. */
const ORG = "https://github.com/gainratio";
const MAINTAINER = "https://github.com/hseshadr";
const repoUrl = (repo) => `${ORG}/${repo}`;

// The three live sites are separate domains with no inbound links between them.
// Every page must reach the other two and the open-source hub, or each stays an island.
const SIBLING_SITES = [
	"https://open-source.gainratio.com/",
	"https://aml-filter.com/",
	"https://almamesh.com/",
];

// A Set, deliberately: these assertions must match a whole href, never a
// substring of one. `"…/hseshadr".includes()`-style checks pass for
// `https://evil.example/?q=https://github.com/hseshadr`, and CodeQL is right to
// flag that shape even inside a test.
function hrefs(document) {
	return new Set(
		[...document.querySelectorAll("a[href]")].map((a) =>
			a.getAttribute("href"),
		),
	);
}
const AI_CRAWLERS = [
	"GPTBot",
	"OAI-SearchBot",
	"ChatGPT-User",
	"ClaudeBot",
	"Claude-Web",
	"anthropic-ai",
	"PerplexityBot",
	"Google-Extended",
	"CCBot",
	"Bytespider",
];

function artifactPath(file) {
	if (DIST_DIR !== undefined) {
		return join(DIST_DIR, file);
	}
	return file === "index.html"
		? join(APP_DIR, file)
		: join(APP_DIR, "public", file);
}

async function artifact(file) {
	return readFile(artifactPath(file), "utf8");
}

async function htmlDocument(file) {
	return new JSDOM(await artifact(file)).window.document;
}

function content(document, selector) {
	const value = document
		.querySelector(selector)
		?.getAttribute("content")
		?.trim();
	assert.ok(value, `missing content for ${selector}`);
	return value;
}

function wordCount(document) {
	const body = document.body.cloneNode(true);
	for (const element of body.querySelectorAll("script, style")) {
		element.remove();
	}
	return body.textContent.trim().split(/\s+/u).filter(Boolean).length;
}

function crawlText(document) {
	return document.body.textContent.replace(/\s+/gu, " ").trim();
}

/** Curly quotes or a line break do not make it another sentence. */
function plain(text) {
	return text
		.replaceAll("’", "'")
		.replace(/[“”]/gu, '"')
		.replace(/\s+/gu, " ")
		.trim();
}

/** The first screen of the front page, in the words a visitor reads there. */
async function firstScreen() {
	const words = await readFile(join(APP_DIR, OUR_TEXTS["front page"]), "utf8");
	const { hero } = JSON.parse(words);
	return {
		headline: plain(`${hero.titleLead} ${hero.titleAccent}${hero.titleTrail}`),
		noFee: plain(hero.titleAccent).toLowerCase(),
		paragraph: plain(hero.lede),
	};
}

/** Every text of ours, by the name of its place. */
async function ourTexts() {
	const read = async ([place, path]) => [
		place,
		plain(await readFile(join(APP_DIR, path), "utf8")),
	];
	return Promise.all(Object.entries(OUR_TEXTS).map(read));
}

/** The text cut where a sentence or a quoted string ends. */
function sentences(text) {
	return text.split(/(?<=[.!?])\s+|["{}]+/u);
}

function softwareApplication(document) {
	const raw = document.querySelector(
		'script[type="application/ld+json"]',
	)?.textContent;
	assert.ok(raw, "missing JSON-LD in index.html");
	const app = JSON.parse(raw)["@graph"].find(
		(node) => node["@type"] === "SoftwareApplication",
	);
	assert.ok(app, "missing SoftwareApplication node in index.html JSON-LD");
	return app;
}

function cspHash(script) {
	const digest = createHash("sha256")
		.update(script.textContent ?? "")
		.digest("base64");
	return `'sha256-${digest}'`;
}

test("root exposes substantive crawlable product content", async () => {
	const document = await htmlDocument("index.html");
	const text = crawlText(document);
	assert.ok(
		wordCount(document) >= 150,
		"root HTML must expose at least 150 crawlable words before JavaScript runs",
	);
	assert.match(text, /signed catalog bundle/i);
	assert.match(text, /BM25/i);
	assert.match(text, /Reciprocal Rank Fusion/i);
});

test("every first meeting with EdgeReco starts with the same sentence", async () => {
	const document = await htmlDocument("index.html");
	const llms = await artifact("llms.txt");
	const config = await readFile(join(APP_DIR, "vite.config.ts"), "utf8");
	const openings = {
		"meta description": content(document, 'meta[name="description"]'),
		"og:description": content(document, 'meta[property="og:description"]'),
		"twitter:description": content(
			document,
			'meta[name="twitter:description"]',
		),
		"JSON-LD description": softwareApplication(document).description,
		"text without JavaScript":
			document.querySelector("noscript p")?.textContent ?? "",
		"llms.txt": llms.replace(/^# EdgeReco\n\n> /u, ""),
		"installed app": config.match(/description:\s*"([^"]+)"/u)?.[1] ?? "",
	};
	for (const [place, text] of Object.entries(openings)) {
		assert.equal(plain(text).slice(0, WHAT_IT_IS.length), WHAT_IT_IS, place);
	}
});

test("whoever doesn't see the page reads the same headline", async () => {
	const { headline } = await firstScreen();
	const document = await htmlDocument("index.html");
	const places = {
		"og:image:alt": content(document, 'meta[property="og:image:alt"]'),
		"twitter:image:alt": content(document, 'meta[name="twitter:image:alt"]'),
		"text without JavaScript":
			document.querySelector("noscript h1")?.textContent ?? "",
	};
	for (const [place, text] of Object.entries(places)) {
		assert.equal(plain(text), `EdgeReco: ${headline}`, place);
	}
});

test("a search result and a shared link carry one title, and it says no fee", async () => {
	const { noFee } = await firstScreen();
	const document = await htmlDocument("index.html");
	const title = document.querySelector("title")?.textContent ?? "";
	assert.ok(title.startsWith("EdgeReco: ") && title.endsWith(noFee), title);
	assert.equal(content(document, 'meta[property="og:title"]'), title);
	assert.equal(content(document, 'meta[name="twitter:title"]'), title);
});

test("whoever doesn't see the page reads the same first paragraph", async () => {
	const { paragraph } = await firstScreen();
	const document = await htmlDocument("index.html");
	const places = {
		"text without JavaScript":
			document.querySelector("noscript")?.textContent ?? "",
		"llms.txt": await artifact("llms.txt"),
	};
	for (const [place, text] of Object.entries(places)) {
		assert.ok(plain(text).includes(paragraph), place);
		assert.match(text, /demo store/u, place);
		assert.doesNotMatch(text, /pretend/iu, place);
	}
});

test("every text that speaks of clicks says the same about them", async () => {
	for (const [place, text] of await ourTexts()) {
		if (place !== "/github") assert.ok(text.includes(WHERE_CLICKS_GO), place);
		const others = sentences(text.replaceAll(WHERE_CLICKS_GO, " ")).filter(
			(sentence) => SHOPPER_DATA.test(sentence) && SENDING.test(sentence),
		);
		assert.deepEqual(others, [], place);
	}
});

test("no text takes the demo's million listings for a million products", async () => {
	for (const [place, text] of await ourTexts()) {
		assert.doesNotMatch(text, /(?:million|1,000,000)[ -]products?\b/iu, place);
	}
});

// Opening the page again without internet fails in Safari's engine.
test("no text promises offline use without saying when", async () => {
	const promise =
		/works offline|working offline|, offline\.|after the first sync/iu;
	for (const [place, text] of await ourTexts()) {
		if (place === "/github") continue; // the "works offline" there is AlmaMesh's
		assert.doesNotMatch(text, promise, place);
	}
});

// They were measured on a list where the right answers are known, not on the demo's.
test("every text with scores names the list they come from", async () => {
	for (const [place, text] of await ourTexts()) {
		if (!/\bP(?:recision)?@10\b/u.test(text)) continue;
		assert.match(text, /separate list of 5,040 made-up products/u, place);
	}
});

test("production artifact exposes a verifiable source identity", async (t) => {
	if (DIST_DIR === undefined) {
		t.skip("build identity exists only in the generated production dist");
		return;
	}
	const identity = JSON.parse(await artifact("build.json"));
	assert.match(identity.commit, /^[0-9a-f]{40}$/u);
	assert.match(identity.version, /^\d+\.\d+\.\d+$/u);
	assert.match(identity.buildTime, /^\d{4}-\d{2}-\d{2}T[^\s]+Z$/u);
	assert.equal(identity.bundleId, "amazon-demo");
	assert.equal(identity.bundleVersion, "v1");
	assert.match(identity.bundleManifestHash, /^[0-9a-f]{64}$/u);
	assert.equal(identity.channel, "stable");
});

test("production artifact carries the canonical-host Pages worker", async (t) => {
	if (DIST_DIR === undefined) {
		t.skip(
			"the advanced-mode worker exists only in the generated production dist",
		);
		return;
	}
	const worker = await artifact("_worker.js");
	assert.match(worker, /www\.edge-reco\.com/u);
	assert.match(worker, /Response\.redirect\(url\.toString\(\), 308\)/u);
	assert.match(worker, /env\.ASSETS\.fetch\(request\)/u);
});

test("root and EdgeProc snippets stay within search-result limits", async () => {
	for (const file of ["index.html", "edgeproc.html"]) {
		const document = await htmlDocument(file);
		const title = document.querySelector("title")?.textContent.trim() ?? "";
		const description = content(document, 'meta[name="description"]');
		assert.ok(
			title.length >= 30 && title.length <= 60,
			`${file} title is ${title.length} chars`,
		);
		assert.ok(
			description.length >= 120 && description.length <= 160,
			`${file} description is ${description.length} chars`,
		);
	}
});

test("every supporting route has complete Open Graph and Twitter metadata", async () => {
	for (const { path, file } of SOCIAL_ROUTES) {
		const document = await htmlDocument(file);
		const canonical = document
			.querySelector('link[rel="canonical"]')
			?.getAttribute("href");
		assert.equal(canonical, `https://edge-reco.com${path}`);

		for (const property of [
			"og:type",
			"og:site_name",
			"og:title",
			"og:description",
			"og:url",
			"og:image",
			"og:image:width",
			"og:image:height",
			"og:image:alt",
		]) {
			content(document, `meta[property="${property}"]`);
		}

		for (const name of [
			"twitter:card",
			"twitter:title",
			"twitter:description",
			"twitter:image",
			"twitter:image:alt",
		]) {
			content(document, `meta[name="${name}"]`);
		}
		assert.equal(content(document, 'meta[property="og:url"]'), canonical);
		assert.equal(
			content(document, 'meta[name="twitter:card"]'),
			"summary_large_image",
		);
	}
});

test("sitemap lists every canonical route with an ISO lastmod date", async () => {
	const document = new JSDOM(await artifact("sitemap.xml"), {
		contentType: "text/xml",
	}).window.document;
	const entries = [...document.querySelectorAll("url")].map((entry) => ({
		loc: entry.querySelector("loc")?.textContent,
		lastmod: entry.querySelector("lastmod")?.textContent,
	}));
	assert.deepEqual(
		entries.map(({ loc }) => loc),
		ROUTES.map(({ path }) => `https://edge-reco.com${path}`),
	);
	for (const { lastmod } of entries) {
		assert.match(lastmod ?? "", /^\d{4}-\d{2}-\d{2}$/u);
		assert.ok(!Number.isNaN(Date.parse(lastmod ?? "")));
	}
});

test("/github links every public repository with real describing copy", async () => {
	const document = await htmlDocument("github.html");
	const links = hrefs(document);
	for (const repo of PUBLIC_REPOS) {
		const url = repoUrl(repo);
		assert.ok(links.has(url), `/github is missing a link to ${repo}`);
	}
	assert.ok(
		links.has(MAINTAINER),
		"/github is missing the maintainer profile link",
	);

	// A bare link is weak; the anchor's surrounding copy is what a crawler
	// weighs. Every repo's list item must carry a sentence, not just a URL.
	for (const repo of PUBLIC_REPOS) {
		const anchor = [...document.querySelectorAll("ul.repos a")].find(
			(a) => a.getAttribute("href") === repoUrl(repo),
		);
		assert.ok(anchor, `${repo} is not listed in a repository list`);
		const copy = anchor.closest("li").textContent.replace(/\s+/gu, " ").trim();
		assert.ok(
			copy.split(" ").length >= 20,
			`${repo} has only ${copy.split(" ").length} words of describing copy`,
		);
	}
});

test("every crawlable page links out to the sibling sites and the org", async () => {
	for (const { file } of ROUTES) {
		const links = hrefs(await htmlDocument(file));
		for (const site of SIBLING_SITES) {
			assert.ok(links.has(site), `${file} does not link to ${site}`);
		}
		assert.ok(
			links.has(ORG),
			`${file} does not link to the gainratio GitHub org`,
		);
	}
});

test("llms.txt lists every repository and every live site", async () => {
	const llms = await artifact("llms.txt");
	for (const repo of PUBLIC_REPOS) {
		assert.ok(llms.includes(repoUrl(repo)), `llms.txt missing ${repo}`);
	}
	for (const site of SIBLING_SITES) {
		assert.ok(llms.includes(site), `llms.txt missing ${site}`);
	}
});

test("unknown routes use a noindex 404 instead of the SPA shell", async () => {
	const document = await htmlDocument("404.html");
	assert.match(content(document, 'meta[name="robots"]'), /noindex/i);
	assert.match(
		document.querySelector("title")?.textContent ?? "",
		/not found/i,
	);
	assert.ok(document.querySelector('a[href="/"]'));

	const redirects = await artifact("_redirects");
	assert.doesNotMatch(redirects, /\/index\.html\s+200/u);
	assert.doesNotMatch(redirects, /^\/\*\s+/mu);
});

test("delivery headers enforce transport and a resource-aware CSP", async () => {
	const headers = await artifact("_headers");
	assert.match(headers, /\/build\.json\s+Cache-Control:\s*no-store/iu);
	assert.match(
		headers,
		/Strict-Transport-Security:\s*max-age=(?:31536000|\d{9,})/iu,
	);
	assert.match(headers, /^\s*! Access-Control-Allow-Origin\s*$/mu);

	const csp = headers
		.split("\n")
		.find((line) => line.trim().startsWith("Content-Security-Policy:"));
	assert.ok(csp, "missing Content-Security-Policy header");
	for (const directive of [
		"default-src 'self'",
		"base-uri 'self'",
		"object-src 'none'",
		"frame-ancestors 'self'",
		"form-action 'self'",
		"script-src 'self' 'wasm-unsafe-eval'",
		"worker-src 'self' blob:",
		"connect-src 'self'",
	]) {
		assert.ok(csp.includes(directive), `CSP missing ${directive}`);
	}
	assert.ok(!csp.includes("script-src *"));
	assert.ok(!csp.includes("'unsafe-eval'"));

	for (const { file } of ROUTES) {
		const document = await htmlDocument(file);
		for (const script of document.querySelectorAll("script:not([src])")) {
			assert.ok(
				csp.includes(cspHash(script)),
				`${file} inline script is not CSP-hashed`,
			);
		}
	}
});

test("delivery headers pin the trust root and immutable release assets", async () => {
	const headers = await artifact("_headers");
	assert.match(
		headers,
		/\/public\.key\s+Content-Type:\s*application\/octet-stream\s+Cache-Control:\s*public,\s*max-age=31536000,\s*immutable/iu,
	);
	for (const path of [
		"/bundle/chunk/*",
		"/bundle/manifest/*",
		"/assets/*",
		"/models/*",
		"/ort/*",
	]) {
		const block = headers.slice(headers.indexOf(path));
		assert.ok(block.startsWith(path), `missing header block for ${path}`);
		assert.match(
			block.split(/\n(?=\/)/u, 1)[0] ?? "",
			/Cache-Control:\s*public,\s*max-age=31536000,\s*immutable/iu,
		);
	}
});

test("the app shell has no third-party font dependency", async () => {
	const document = await htmlDocument("index.html");
	const externalFonts = [...document.querySelectorAll("link[href]")]
		.map((link) => link.getAttribute("href") ?? "")
		.filter((href) => /fonts\.(?:googleapis|gstatic)\.com/u.test(href));
	assert.deepEqual(externalFonts, []);

	const headers = await artifact("_headers");
	assert.doesNotMatch(headers, /fonts\.(?:googleapis|gstatic)\.com/u);
	assert.doesNotMatch(headers, /media-amazon\.com/u);

	const serviceWorkerConfig = await readFile(
		join(APP_DIR, "vite.config.ts"),
		"utf8",
	);
	assert.doesNotMatch(
		serviceWorkerConfig,
		/"(?:huggingface\.co|hf\.co|cdn\.jsdelivr\.net)"/u,
	);
});

test("robots.txt and llms.txt keep AI crawlers and canonical sources accessible", async () => {
	const robots = await artifact("robots.txt");
	for (const crawler of AI_CRAWLERS) {
		assert.match(robots, new RegExp(`User-agent: ${crawler}\\s+Allow: /`, "u"));
	}
	assert.match(robots, /Sitemap: https:\/\/edge-reco\.com\/sitemap\.xml/u);

	const llms = await artifact("llms.txt");
	for (const url of [
		"https://edge-reco.com/",
		"https://edge-reco.com/on-device-search",
		"https://edge-reco.com/edgeproc",
		"https://edge-reco.com/github",
		"https://edge-reco.com/faq",
		"https://open-source.gainratio.com/",
		"https://browser.gainratio.com/",
		"https://github.com/gainratio/edge-reco",
		"https://github.com/gainratio/edge-proc",
	]) {
		assert.ok(llms.includes(url), `llms.txt missing ${url}`);
	}
});

test("root SoftwareApplication JSON-LD exposes free-access offer and GainRatio publisher", async () => {
	const app = softwareApplication(await htmlDocument("index.html"));
	assert.equal(app.isAccessibleForFree, true);
	assert.deepEqual(app.offers, {
		"@type": "Offer",
		price: "0",
		priceCurrency: "USD",
	});
	assert.equal(app.codeRepository, "https://github.com/gainratio/edge-reco");
	assert.equal(
		app.publisher["@id"],
		"https://open-source.gainratio.com/#gainratio",
	);
	assert.match(app.keywords, /SQLite WASM/u);
	assert.match(app.keywords, /TurboQuant/u);
});

test("every HTML route and file sets Cache-Control no-transform to block edge script injection", async () => {
	const headers = await artifact("_headers");
	const blocks = new Map();
	let currentPath = null;
	for (const rawLine of headers.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
			currentPath = trimmed;
			blocks.set(currentPath, []);
		} else if (currentPath) {
			blocks.get(currentPath).push(trimmed);
		}
	}
	const requiredHtmlPaths = new Set(["/404.html"]);
	for (const { path, file } of ROUTES) {
		requiredHtmlPaths.add(path);
		requiredHtmlPaths.add(`/${file}`);
	}
	for (const routePath of requiredHtmlPaths) {
		const directives = blocks.get(routePath) ?? [];
		assert.ok(
			directives.some((line) =>
				/^Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate,\s*no-transform$/iu.test(
					line,
				),
			),
			`_headers missing Cache-Control no-transform for ${routePath}`,
		);
	}
});
