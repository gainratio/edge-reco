import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
// @ts-expect-error -- plain-ESM harness, no types (same shape as tests/e2e-c1/catalog-server.mjs).
import { startPagesServer } from "../e2e-offline/pages-server.mjs";
import { LAUNCH } from "../launch";

/**
 * A shop's own products open in the store.
 *
 * "Put your own products in the store" in docs/QUICKSTART.md is run word for word: the
 * three commands that make the list, and the lines that copy it into the built store.
 * Since #255 a store like that had stopped with "wanted path ivf_centroids.f32 is not in
 * the signed manifest". Every other test opens the demo's list, so none of them noticed.
 */

const REPO = resolve(import.meta.dirname, "../../../..");
const DIST = join(REPO, "frontend/app/dist");
const SOCKS = "Merino Wool Hiking Socks";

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
 * The home folder in which the guide's three commands were run. CI runs them beforehand,
 * in the container that has Python, and names the folder in OWN_STORE_HOME.
 */
function homeWithOwnList(scratch: string): string {
	const prepared = process.env.OWN_STORE_HOME;
	if (prepared !== undefined) return prepared;
	execFileSync(
		"uv",
		["run", "python", "scripts/run_own_store_guide.py", scratch],
		{ cwd: join(REPO, "backend"), stdio: "inherit" },
	);
	return scratch;
}

let scratch: string;
let store: { readonly url: string; close(): Promise<void> };

test.beforeAll(async () => {
	test.setTimeout(300_000);
	scratch = mkdtempSync(join(tmpdir(), "own-store-"));
	const home = homeWithOwnList(scratch);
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
	await expect(cards).toHaveCount(3);
	await expect(firstName).not.toHaveText(SOCKS);

	await page
		.getByRole("searchbox", { name: "Search products" })
		.fill("something warm for my feet");
	await expect(firstName).toHaveText(SOCKS);

	const picture = cards.first().locator("img");
	await expect(picture).toHaveAttribute("src", "/images/SOCK-1.svg");
	await expect
		.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);
	expect(pageErrors).toEqual([]);
});
