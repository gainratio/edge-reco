import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, type Page, test } from "@playwright/test";

import { MODEL_FILES, MODEL_ID } from "../../scripts/download-model.mjs";

const CARD = "main article.card button.card__overlay";
/**
 * The button that opens the store. A rollback puts the release before this one back
 * online and runs this check on it, so for one release the old name counts too.
 */
const LAUNCH = /^(Try it: search 1,000,000 products|▶ Launch the live demo)$/;
const BASE_URL = process.env.LIVE_BASE_URL ?? "https://edge-reco.com";
const ORIGIN = new URL(BASE_URL).origin;
const EXPECTED_SHA = process.env.EXPECTED_SHA ?? "";
const sourceLatest = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../backend/examples/catalog/latest",
);

async function ensurePageOrigin(page: Page) {
	let currentOrigin = "";
	try {
		currentOrigin = new URL(page.url()).origin;
	} catch {
		currentOrigin = "";
	}
	if (currentOrigin !== ORIGIN) {
		await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
	}
}

async function fetchJson(page: Page, path: string) {
	await ensurePageOrigin(page);
	return page.evaluate(async (targetPath) => {
		const response = await fetch(targetPath, { cache: "no-store" });
		if (!response.ok)
			throw new Error(`${targetPath} returned ${response.status}`);
		return response.json();
	}, path);
}

async function verifyRelease(page: Page) {
	if (!/^[0-9a-f]{40}$/u.test(EXPECTED_SHA))
		throw new Error("invalid release SHA");
	const identity = await fetchJson(page, "/build.json");
	if (identity.commit !== EXPECTED_SHA)
		throw new Error("live source identity drifted");
	const committed = JSON.parse(await readFile(sourceLatest, "utf8"));
	const bundle = await fetchJson(page, "/bundle/latest");
	if (JSON.stringify(bundle) !== JSON.stringify(committed))
		throw new Error("live signed bundle drifted");
	if (identity.bundleManifestHash !== bundle.manifest_hash)
		throw new Error("bundle identity drifted");
}

async function verifyModels(page: Page) {
	await ensurePageOrigin(page);
	for (const file of MODEL_FILES) {
		const digest = await page.evaluate(
			async ({ modelId, filePath }) => {
				const response = await fetch(`/models/${modelId}/${filePath}`);
				if (!response.ok) throw new Error(`live model missing: ${filePath}`);
				const bytes = await response.arrayBuffer();
				const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
				return Array.from(new Uint8Array(hashBuffer))
					.map((b) => b.toString(16).padStart(2, "0"))
					.join("");
			},
			{ modelId: MODEL_ID, filePath: file.path },
		);
		if (digest !== file.sha256)
			throw new Error(`live model hash mismatch: ${file.path}`);
	}
}

async function verifyRedirect(page: Page) {
	const path = "/faq?source=deploy-check";
	const sourceUrl = `https://www.edge-reco.com${path}`;
	let redirectStatus = 0;
	let redirectLocation: string | null = null;
	const onResponse = (response: import("@playwright/test").Response) => {
		if (response.url() === sourceUrl && redirectStatus === 0) {
			redirectStatus = response.status();
			redirectLocation = response.headers().location ?? null;
		}
	};
	page.on("response", onResponse);
	try {
		await page.goto(sourceUrl, { waitUntil: "domcontentloaded" });
	} finally {
		page.off("response", onResponse);
	}
	if (![301, 308].includes(redirectStatus))
		throw new Error("canonical redirect status drifted");
	if (redirectLocation !== `${BASE_URL}${path}`)
		throw new Error("canonical redirect target drifted");
}

function backendCalls(page: Page) {
	return page
		.locator(".metrics-strip__tile")
		.filter({ hasText: "backend calls" })
		.locator(".metrics-strip__value");
}

// Dagger `deploy` runs both tags right after upload; a red run rolls production
// back to the deployment that was live before. The rollback's recovery smoke and
// the scheduled `live-probe` workflow run only `@fresh`, because the deployment
// they check is not the one this checkout's EXPECTED_SHA describes.
test("production serves the exact signed release", {
	tag: "@release",
}, async ({ page }) => {
	await verifyRelease(page);
	await verifyModels(page);
	await verifyRedirect(page);
});

test("fresh visitor completes the backend-free signed storefront journey", {
	tag: "@fresh",
}, async ({ context, page }) => {
	const foreign: string[] = [];
	const errors: string[] = [];
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin === ORIGIN || ["blob:", "data:"].includes(url.protocol)) {
			return route.continue();
		}
		foreign.push(url.href);
		return route.abort();
	});
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});

	await page.goto("/");
	await page.getByRole("button", { name: LAUNCH }).click();
	await expect(page.locator(CARD).first()).toBeVisible();
	await page.getByRole("searchbox", { name: "Search products" }).fill("shirt");
	await expect(page.locator(CARD).first()).toBeVisible();
	await page.locator(CARD).first().click();
	await expect(page.locator(".pdp__title")).toBeVisible();
	await expect(
		page.locator("section.rail--row:has(h2:text-is('Similar items'))"),
	).toBeVisible();
	await page.locator("button.pdp__back").click();
	await expect(backendCalls(page)).toHaveText("0");
	expect(foreign, "production attempted network egress").toEqual([]);
	expect(errors, "production emitted browser errors").toEqual([]);
});
