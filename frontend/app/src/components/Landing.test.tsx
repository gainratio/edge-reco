import { existsSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CATALOG_PRODUCTS,
	FRONT_TILES,
	LANDING_QUALITY_METRICS,
	MODEL_DOWNLOAD,
	RECORDED_METRICS,
} from "../metrics/landing-figures";
import { Landing } from "./Landing";
import { LANDING_EXAMPLE } from "./landingExample";

afterEach(cleanup);

/** Everything a visitor reads without opening "What we measured". */
function visibleText(): string {
	const page = screen.getByRole("main").cloneNode(true) as HTMLElement;
	for (const details of page.querySelectorAll("details")) {
		for (const child of [...details.children]) {
			if (child.tagName !== "SUMMARY") child.remove();
		}
	}
	return page.textContent ?? "";
}

describe("Landing", () => {
	it("leads with the million products and where the search runs", () => {
		render(<Landing onLaunch={() => {}} />);
		const heading = screen.getByRole("heading", { level: 1 });
		expect(heading).toHaveTextContent(
			/search 1 million products.*shopper.s browser/i,
		);
		expect(heading.querySelector("em")).toHaveTextContent(/shopper.s browser/);
		// The headline's million is the demo's real count, not a round guess.
		expect(CATALOG_PRODUCTS).toBe(1_000_000);
	});

	it("says who it is for and why it costs less", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(visibleText()).toMatch(/online stores/i);
		expect(visibleText()).toMatch(/charge for every search/i);
		// The honest half of the claim: free searches are not free hosting.
		expect(visibleText()).toMatch(/pay only for ordinary web hosting/i);
	});

	// The page once led with shard counts, hash names and quantization bits. A
	// store owner has to be able to read everything outside the details box.
	it("explains itself without engine words", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(visibleText()).not.toMatch(
			/\b(shards?|ivf|opfs|ed25519|sha-?256|bm25|fts5|turboquant|wasm|rpcs?|rrf|mmr|λ|delta|cdc|chunks?|heap|backend|inference|rerank\w*|re-rank\w*|in-tab|cdn|embeddings?|models?|quantiz\w*|ndcg|recall|precision|f1|held-out|scorer|oracle|ceiling|signed|sync\w*|kiosk|bundle|nimbus)\b/i,
		);
	});

	it("makes no promise the product does not keep", () => {
		render(<Landing onLaunch={() => {}} />);
		const text = screen.getByRole("main").textContent ?? "";
		// Nothing in EdgeReco sends recorded clicks back to a store's server.
		expect(text).not.toMatch(/push|origin once online|virtually free|syncs/i);
		// Hype the numbers do not carry.
		expect(text).not.toMatch(/slash|unlock|effortless|supercharge|instant/i);
		// Not every product can be found by its name yet, and the million holds
		// color variants, so the page may not say they are all different.
		expect(text).not.toMatch(/any product by|different products|unique/i);
	});

	it("shows what a search costs, how many products, and what is sent away", () => {
		render(<Landing onLaunch={() => {}} />);
		const tiles = [...document.querySelectorAll(".metric-tile")];
		expect(tiles.map((tile) => tile.firstChild?.textContent)).toEqual([
			"$0",
			"1,000,000",
			"0",
		]);
		expect(tiles).toHaveLength(FRONT_TILES.length);
	});

	// Nothing is timed while you read this page, so a speed in view would be an advert.
	it("states no speed outside the box that says when it was measured", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(visibleText()).not.toMatch(/\d\s?(ms|s|seconds?)\b/i);
	});

	it("shows a real example: the words typed and the three products found", () => {
		render(<Landing onLaunch={() => {}} />);
		const example = screen.getByRole("figure", { name: /example/i });
		expect(example).toHaveTextContent(LANDING_EXAMPLE.query);
		const shown = within(example).getAllByRole("listitem");
		expect(shown).toHaveLength(3);
		LANDING_EXAMPLE.results.forEach(({ title, price, image }, index) => {
			for (const words of [...title.split(" | "), price]) {
				expect(shown[index]).toHaveTextContent(words);
			}
			expect(shown[index]?.querySelector("img")).toHaveAttribute("src", image);
			expect(existsSync(join("public", image))).toBe(true);
		});
	});

	it("says why those three, and only what the example proves", () => {
		render(<Landing onLaunch={() => {}} />);
		const example = screen.getByRole("figure", { name: /example/i });
		expect(example).toHaveTextContent(/didn.t name a product/);
		const names = LANDING_EXAMPLE.results
			.map(({ title }) => title.toLowerCase())
			.join(" ");
		for (const word of LANDING_EXAMPLE.query.toLowerCase().split(" ")) {
			expect(names).not.toContain(word);
		}
	});

	it("says what to know before using it", () => {
		render(<Landing onLaunch={() => {}} />);
		const limits = screen.getByRole("region", { name: /before you use it/i });
		expect(limits).toHaveTextContent(/developer/i);
		expect(limits).toHaveTextContent(
			new RegExp(`first search.*more than ${MODEL_DOWNLOAD}`),
		);
		expect(limits).toHaveTextContent(/anyone can download your product list/i);
		expect(limits).toHaveTextContent(/no screen for moving products/i);
		expect(limits).toHaveTextContent(/this browser/i);
		// Visitors to whom the page must not promise the whole million.
		expect(limits).toHaveTextContent(/private window, Safari.*starter list/i);
	});

	// Offline, a store that was opened but never searched cannot search: the part
	// that reads the shopper's words arrives with the first search.
	it("says what a shopper can do without a connection, and what not", () => {
		render(<Landing onLaunch={() => {}} />);
		const offline = screen
			.getByRole("heading", { name: /working offline/i })
			.closest("article");
		expect(offline).toHaveTextContent(/after .*first search/i);
		expect(offline).toHaveTextContent(/only.*already on the device/i);
		expect(offline).toHaveTextContent(/can miss/i);
	});

	it("says shoppers' activity is not sent to a server", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(screen.getByText(/never sent to a server/)).toBeInTheDocument();
	});

	it("keeps every measured figure one click away, with its date", () => {
		render(<Landing onLaunch={() => {}} />);
		const details = screen.getByText("What we measured").closest("details");
		if (details === null) throw new Error("the figures have no details box");
		expect(details).not.toHaveAttribute("open");
		expect(details).toHaveTextContent("November 15, 2026");
		expect(details).toHaveTextContent(/fast computer and connection/i);
		for (const { num } of [...RECORDED_METRICS, ...LANDING_QUALITY_METRICS]) {
			expect(details).toHaveTextContent(num);
		}
		// The names an engineer would look for stay next to the plain words.
		for (const term of [
			"~1.5 s",
			"97.4%",
			"Precision@10",
			"Recall@24",
			"F1@24",
			"nDCG@10",
			"MRR",
			"MAP",
			"JS heap",
			"trec_eval",
		]) {
			expect(details).toHaveTextContent(term);
		}
	});

	it("leaves no gap where a number should be", () => {
		render(<Landing onLaunch={() => {}} />);
		const text = screen.getByRole("main").textContent ?? "";
		expect(text).not.toMatch(/\{\{|\bNaN\b|undefined/);
	});

	it("opens the demo store from a button that names the million", async () => {
		const onLaunch = vi.fn();
		render(<Landing onLaunch={onLaunch} />);
		await userEvent.click(
			screen.getByRole("button", { name: "Try it: search 1,000,000 products" }),
		);
		expect(onLaunch).toHaveBeenCalledTimes(1);
	});
});
