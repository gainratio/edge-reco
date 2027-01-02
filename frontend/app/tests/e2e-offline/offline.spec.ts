import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { LAUNCH } from "../launch";

/**
 * THE airplane-mode proof. After one online sync the whole store works with the
 * network cut: the SW serves the shell, transformers.js's own `transformers-cache`
 * (CacheStorage) holds the self-hosted /models/ weights, OPFS holds the bundle.
 * Because boot warms the embedder model before the Storefront mounts, a
 * Storefront that mounts OFFLINE is itself proof the model was served from cache.
 *
 * Flow (robust against the SW-not-yet-controlling race): launch online so the SW
 * installs + caches the shell, transformers-cache gets the weights and OPFS gets
 * the bundle; reload online so the SW is guaranteed to CONTROL the page (the
 * offline shell reload then surely works); then cut the network, reload, and
 * relaunch — a mount with zero network is the proof.
 */
const PRODUCT_CARD = "main article.card button.card__overlay";
const OFFLINE_BADGE = ".offline-badge";

async function launch(page: Page): Promise<void> {
	const launchButton = page.getByRole("button", {
		name: LAUNCH,
	});
	if (await launchButton.isVisible()) {
		await launchButton.click();
	}
	await expect(page.locator(PRODUCT_CARD).first()).toBeVisible({
		timeout: 240_000,
	});
}

/**
 * Re-apply the emulated offline state to the document a reload just created.
 *
 * `context.setOffline(true)` cuts the network at the browser context and that cut
 * SURVIVES a reload — every request the offline page makes still fails. What does
 * NOT survive, as of the Chromium that Playwright 1.62 bundles (chromium-1234 /
 * Chrome 151; chromium-1228 kept it), is the renderer-side half: a navigation
 * served by the service worker boots its new document with the default network
 * state, so `navigator.onLine` reads back `true` on a context that is still
 * offline. And because the state never TRANSITIONS, no `offline` event fires
 * either — so nothing that listens for one can self-correct.
 *
 * That is emulation leaking, not a product bug: a real browser derives
 * `navigator.onLine` from the OS, which is process-global and survives navigation.
 * So we re-sync the renderer instead of relaxing the assertion. `setOffline(true)`
 * a second time is a no-op (Playwright short-circuits on unchanged state) and
 * toggling false→true would briefly REALLY reconnect the network mid-proof, which
 * is the one thing this test must never do. Sending the CDP command directly
 * re-applies offline to the live document without ever going online.
 *
 * The session is deliberately left attached: `Network.emulateNetworkConditions` is
 * scoped to its CDP session, so detaching immediately reverts the override and
 * `navigator.onLine` snaps back to `true`. Playwright tears the session down with
 * the page at end of test.
 */
async function reassertOffline(
	context: BrowserContext,
	page: Page,
): Promise<void> {
	const cdp = await context.newCDPSession(page);
	await cdp.send("Network.emulateNetworkConditions", {
		offline: true,
		latency: 0,
		downloadThroughput: -1,
		uploadThroughput: -1,
	});
	await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
}

test("storefront works fully offline after one online sync", async ({
	page,
	context,
}) => {
	// Surface anything that tries (and fails) to hit the network once offline —
	// the debug hook for the known model-cache risk.
	page.on("requestfailed", (request) => {
		console.log(`requestfailed: ${request.method()} ${request.url()}`);
	});

	// 1. Warm online: the SW installs + caches the shell; the embedder populates
	//    transformers-cache with the /models/ weights; OPFS gets the bundle.
	await page.goto("/");
	await page.evaluate(() => navigator.serviceWorker.ready);
	await launch(page);

	// 2. Reload online so the SW DEFINITELY controls the page/worker — the shell
	//    reload offline depends on it. This removes the first-load
	//    "activated-but-not-yet-controlling" race.
	await page.reload();
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		// Wait until this client is actually controlled, not merely until a SW is ready.
		if (!navigator.serviceWorker.controller) {
			await new Promise<void>((resolve) => {
				navigator.serviceWorker.addEventListener(
					"controllerchange",
					() => resolve(),
					{ once: true },
				);
			});
		}
	});
	await launch(page);

	// 3. Cut the network at the browser context.
	await context.setOffline(true);

	// 4. Reload. Shell ← SW precache, bundle ← OPFS, model ← transformers-cache.
	//    No network.
	await page.reload();

	// 5. Re-sync the reloaded document's network state (see reassertOffline), then
	//    PROVE the network is still genuinely cut — the re-assert must restore what
	//    the browser reports, never quietly restore connectivity. A same-origin
	//    fetch that bypasses the SW must reject.
	await reassertOffline(context, page);
	const reachedNetwork = await page.evaluate(async () => {
		try {
			await fetch(`/public.key?offline-probe=${Date.now()}`, {
				cache: "no-store",
			});
			return true;
		} catch {
			return false;
		}
	});
	expect(
		reachedNetwork,
		"the network must still be cut after re-asserting",
	).toBe(false);

	await launch(page); // mounts offline ⇒ model + bundle + shell all served without network
	await expect(page.locator(OFFLINE_BADGE)).toBeVisible();
	await expect(page.locator("h2:text-is('Recommended for you')")).toBeVisible();

	await page.screenshot({ path: "test-results/offline.png", fullPage: true });
});
