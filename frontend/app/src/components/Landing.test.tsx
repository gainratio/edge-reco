import { existsSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BUNDLE_SIZE,
	CATALOG_PRODUCTS,
	FIRST_SEARCH,
	LANDING_METRICS,
	LANDING_QUALITY_METRICS,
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

/** "snores" and "snoring" are one word to a shopper, so only the start is compared. */
const SAME_WORD_LETTERS = 4;

function wordStarts(text: string): string[] {
	const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
	return words.map((word) => word.slice(0, SAME_WORD_LETTERS));
}

describe("Landing", () => {
	it("leads with the million products and no fee per search", () => {
		render(<Landing onLaunch={() => {}} />);
		const heading = screen.getByRole("heading", { level: 1 });
		expect(heading).toHaveTextContent(
			/^Search 1 million products, with no fee per search\.$/,
		);
		expect(heading.querySelector("em")).toHaveTextContent("no fee per search");
		// The headline's million is the demo's real count, not a round guess.
		expect(CATALOG_PRODUCTS).toBe(1_000_000);
	});

	// A shop owner took EdgeReco for a service to sign up for. It is free software,
	// somebody has to build it in, and free searches are not free hosting.
	it("says on the first screen what it is, what it costs and what it takes", () => {
		render(<Landing onLaunch={() => {}} />);
		const hero = within(screen.getByRole("banner"));
		expect(hero.getByText(/online stores/i)).toBeInTheDocument();
		const lede = hero.getByText(/charge for every search/i);
		expect(lede).toHaveTextContent(/It.s free\. A developer builds it into/);
		expect(lede).toHaveTextContent(/pay only for ordinary web hosting/);
	});

	it("calls the demo store by one name", () => {
		render(<Landing onLaunch={() => {}} />);
		const text = screen.getByRole("main").textContent ?? "";
		expect(text).toMatch(/demo store: nothing is for sale/);
		expect(text).not.toMatch(/pretend/i);
	});

	it("gives the reasons for it, then the reasons against, then how it works", () => {
		render(<Landing onLaunch={() => {}} />);
		const headings = screen.getAllByRole("heading", { level: 2 });
		expect(headings.map((heading) => heading.textContent)).toEqual([
			"What you get",
			"Before you use it",
			"How it works",
			"What we measured",
		]);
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

	// A speed in view is an advert, unless the page says what was timed. One does:
	// how long a new shopper waits for the first search.
	it("gives no speed in view but the recorded wait for a first search", () => {
		render(<Landing onLaunch={() => {}} />);
		const times = visibleText().match(/\d[\d.]*\s?(ms|s|seconds?)\b/gi) ?? [];
		expect(new Set(times)).toEqual(new Set([`${FIRST_SEARCH.wait} seconds`]));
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

	// "my husband snores" once stood over three names with "Snore" in them. Any search
	// box finds those, so the example showed nothing.
	it("says that no word typed is in the names, and it is true", () => {
		render(<Landing onLaunch={() => {}} />);
		const example = screen.getByRole("figure", { name: /example/i });
		expect(example).toHaveTextContent(
			/none of the shopper.s words are in these product names/i,
		);
		const typed = wordStarts(LANDING_EXAMPLE.query);
		const named = LANDING_EXAMPLE.results.flatMap(({ title }) =>
			wordStarts(title),
		);
		expect(typed).not.toHaveLength(0);
		expect(typed.filter((word) => named.includes(word))).toEqual([]);
	});

	it("says what to know before using it", () => {
		render(<Landing onLaunch={() => {}} />);
		const limits = screen.getByRole("region", { name: /before you use it/i });
		expect(limits).toHaveTextContent(/need a developer/i);
		expect(limits).toHaveTextContent(
			/no ready-made add-on for Shopify or WooCommerce/,
		);
		expect(limits).toHaveTextContent(/understands English/);
		expect(limits).toHaveTextContent(
			`from your web host, so check what it charges for downloads. The demo store’s list takes up ${BUNDLE_SIZE}`,
		);
		expect(limits).toHaveTextContent(/anyone can download your product list/i);
		expect(limits).toHaveTextContent(/no screen for moving products/i);
		expect(limits).toHaveTextContent(/this browser/i);
		// Visitors to whom the page must not promise the whole million.
		expect(limits).toHaveTextContent(/private window, Safari.*starter list/i);
	});

	it("says how long a new shopper waits, by the button and among the limits", () => {
		render(<Landing onLaunch={() => {}} />);
		const waiting = new RegExp(
			`first search downloads about ${FIRST_SEARCH.download}.*about ${FIRST_SEARCH.wait} seconds.*fast connection`,
		);
		expect(screen.getByRole("banner")).toHaveTextContent(waiting);
		expect(
			screen.getByRole("region", { name: /before you use it/i }),
		).toHaveTextContent(waiting);
	});

	it("says what the store has to do when a price changes", () => {
		render(<Landing onLaunch={() => {}} />);
		const how = screen.getByRole("region", { name: /how it works/i });
		expect(how).toHaveTextContent(
			/price changes or something sells out.*run the tool again.*upload/,
		);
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
		for (const { num } of [...LANDING_METRICS, ...LANDING_QUALITY_METRICS]) {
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
