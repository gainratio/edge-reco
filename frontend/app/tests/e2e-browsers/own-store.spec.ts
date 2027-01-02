import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
// @ts-expect-error -- plain-ESM harness, no types (same shape as tests/e2e-c1/catalog-server.mjs).
import { startPagesServer } from "../e2e-offline/pages-server.mjs";
import { LAUNCH } from "../launch";

/**
 * A shop's own products open in the store, however many they are.
 *
 * "Put your own products in the store" in docs/QUICKSTART.md is run word for word: the
 * three commands that make the list, and the lines that copy it into the built store.
 * Since #255 a store like that had stopped with "wanted path ivf_centroids.f32 is not in
 * the signed manifest". Every other test opens the demo's list, so none of them noticed.
 *
 * The second shop sells 17,000 made-up products besides the guide's three. One file doesn't
 * hold them, so the guide's products are in a file that only a search opens.
 */

const REPO = resolve(import.meta.dirname, "../../../..");
const DIST = join(REPO, "frontend/app/dist");
const SOCKS = "Merino Wool Hiking Socks";
/** Their brand, as a picture prints it. */
const SOCKS_BRAND = "NORTHFOLD";
/** How many cards the page shows before a search. */
const PAGE_CARDS = 24;

/** The guide's lines that put the shop's files in place of the demo's. */
function copyCommands(): string {
	const guide = readFileSync(join(REPO, "docs/QUICKSTART.md"), "utf8");
	const block = /```bash\n([^`]*dist\/bundle[^`]*)```/.exec(guide)?.[1];
	if (block === undefined) {
		throw new Error("docs/QUICKSTART.md no longer fills the built store");
	}
	return block;
}

/**
 * The home folder in which the guide's three commands were run, for a list with `more`
 * products than the guide's. CI runs them beforehand, in the container that has Python, and
 * names the parent of these folders in OWN_STORE_HOMES.
 */
function homeWithOwnList(scratch: string, more: number): string {
	const prepared = process.env.OWN_STORE_HOMES;
	if (prepared !== undefined) return join(prepared, String(more));
	execFileSync(
		"uv",
		["run", "python", "scripts/run_own_store_guide.py", scratch, String(more)],
		{ cwd: join(REPO, "backend"), stdio: "inherit" },
	);
	return scratch;
}

for (const more of [0, 17_000]) {
	test.describe(`a shop with ${more + 3} products`, () => {
		let scratch: string;
		let store: { readonly url: string; close(): Promise<void> };

		test.beforeAll(async () => {
			test.setTimeout(300_000);
			scratch = mkdtempSync(join(tmpdir(), "own-store-"));
			const home = homeWithOwnList(scratch, more);
			cpSync(DIST, join(scratch, "app/dist"), {
				recursive: true,
				// The guide deletes the demo's lists next; they are most of the 200 MB.
				filter: (path) => !path.startsWith(join(DIST, "bundle")),
			});
			execFileSync("bash", ["-euc", copyCommands()], {
				cwd: scratch,
				env: { ...process.env, HOME: home },
			});
			store = await startPagesServer({ root: join(scratch, "app/dist") });
		});

		test.afterAll(async () => {
			await store?.close();
			rmSync(scratch, { recursive: true, force: true });
		});

		test("the guide's products open, and the search finds the right one", async ({
			page,
		}) => {
			const pageErrors: string[] = [];
			page.on("pageerror", (error) => pageErrors.push(String(error)));
			const cards = page.locator("main article.card");
			const firstName = cards.first().locator(".card__title");

			await page.goto(`${store.url}/`);
			await page.getByRole("button", { name: LAUNCH }).click();
			await expect(cards).toHaveCount(Math.min(more + 3, PAGE_CARDS));
			await expect(firstName).not.toHaveText(SOCKS);

			await page
				.getByRole("searchbox", { name: "Search products" })
				.fill("something warm for my feet");
			await expect(firstName).toHaveText(SOCKS);

			const picture = cards.first().locator("img");
			await expect
				.poll(() =>
					picture.evaluate((img: HTMLImageElement) => img.naturalWidth),
				)
				.toBeGreaterThan(0);
			// In a long list many products share a picture, and that one names no brand.
			const src = await picture.getAttribute("src");
			const drawing = await (
				await page.request.get(`${store.url}${src}`)
			).text();
			const brandShown = /<text[^>]*>([^<]*)/.exec(drawing)?.[1];
			expect([SOCKS_BRAND, undefined]).toContain(brandShown);

			// The address of a product page says which file the product is in.
			const openProduct = page.locator("h1.pdp__title");
			await cards.first().click();
			await expect(openProduct).toHaveText(SOCKS);
			await page.reload();
			await expect(openProduct).toHaveText(SOCKS);
			expect(pageErrors).toEqual([]);
		});
	});
}
