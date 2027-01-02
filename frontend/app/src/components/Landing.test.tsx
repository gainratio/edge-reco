import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CATALOG_PRODUCTS,
	LANDING_MEASURED_ON,
	LANDING_METRICS,
	MEASURED_DETAILS,
	QUALITY_FIGURES,
} from "../metrics/landing-figures";
import { Landing } from "./Landing";
import { LANDING_EXAMPLE } from "./landingExample";

afterEach(cleanup);

/** Everything a visitor reads without opening "How we measured this". */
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
			/search 1 million products.*shopper's browser/i,
		);
		expect(heading.querySelector("em")).toHaveTextContent("shopper's browser");
		// The headline's million is the demo's real count, not a round guess.
		expect(CATALOG_PRODUCTS).toBe(1_000_000);
	});

	it("says who it is for and why it costs less", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(visibleText()).toMatch(/online stores/i);
		expect(visibleText()).toMatch(/no search server to pay for/i);
		// The honest half of the claim: free searches are not free hosting.
		expect(visibleText()).toMatch(/pay only to host the files/i);
	});

	// The page once led with shard counts, hash names and quantization bits. A
	// store owner has to be able to read everything outside the details box.
	it("explains itself without engine words", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(visibleText()).not.toMatch(
			/\b(shards?|ivf|opfs|ed25519|sha-?256|bm25|fts5|turboquant|wasm|rpcs?|rrf|mmr|λ|delta|cdc|chunks?|heap|backend|inference|rerank\w*|re-rank\w*|in-tab|cdn|embeddings?|quantiz\w*|ndcg|recall|precision|f1|held-out|scorer|oracle|ceiling|signed bundle|kiosk|bundle|nimbus)\b/i,
		);
	});

	it("makes no promise the product does not keep", () => {
		render(<Landing onLaunch={() => {}} />);
		const text = screen.getByRole("main").textContent ?? "";
		// Nothing in EdgeReco sends recorded clicks back to a store's server.
		expect(text).not.toMatch(/push|origin once online|virtually free|syncs/i);
		// Hype the numbers do not carry.
		expect(text).not.toMatch(/slash|unlock|effortless|supercharge|instant/i);
	});

	it("shows four figures, each from the recorded measurement or the catalog", () => {
		render(<Landing onLaunch={() => {}} />);
		const tiles = document.querySelectorAll(".metric-tile");
		expect(tiles).toHaveLength(4);
		LANDING_METRICS.forEach((metric, index) => {
			expect(tiles[index]).toHaveTextContent(
				`${metric.num}${metric.unit ?? ""}`,
			);
		});
		// A time without a date and a machine is an advert, not a measurement.
		expect(visibleText()).toContain(LANDING_MEASURED_ON);
		expect(visibleText()).toMatch(/fast computer and connection/i);
	});

	it("shows a real example: the words typed and the three products found", () => {
		render(<Landing onLaunch={() => {}} />);
		const example = screen.getByRole("figure", { name: /example/i });
		expect(example).toHaveTextContent(LANDING_EXAMPLE.query);
		for (const product of LANDING_EXAMPLE.results) {
			expect(example).toHaveTextContent(product.title);
			expect(example).toHaveTextContent(product.price);
		}
		// The point of the card: the shopper's words are not the product's words.
		expect(LANDING_EXAMPLE.query).not.toMatch(/orthopedic/i);
		expect(example).toHaveTextContent(/never typed “orthopedic”/);
	});

	it("says what to know before using it", () => {
		render(<Landing onLaunch={() => {}} />);
		const limits = screen.getByRole("region", { name: /before you use it/i });
		expect(limits).toHaveTextContent(/developer/i);
		expect(limits).toHaveTextContent(/first search.*more/i);
		expect(limits).toHaveTextContent(/this browser/i);
		// Visitors to whom the page must not promise the whole million.
		expect(limits).toHaveTextContent(/private window, Safari.*504 products/i);
	});

	it("says what a search can miss without a connection", () => {
		render(<Landing onLaunch={() => {}} />);
		const offline = screen
			.getByRole("heading", { name: /without a connection/i })
			.closest("article");
		expect(offline).toHaveTextContent(/only.*already on the device/i);
		expect(offline).toHaveTextContent(/can miss/i);
	});

	it("says shoppers' activity is not sent to a server", () => {
		render(<Landing onLaunch={() => {}} />);
		expect(screen.getByText(/never sent to a server/)).toBeInTheDocument();
	});

	it("keeps every measured figure, one click away", () => {
		render(<Landing onLaunch={() => {}} />);
		const summary = screen.getByText("How we measured this");
		const details = summary.closest("details");
		if (details === null) throw new Error("the figures have no details box");
		expect(details).not.toHaveAttribute("open");
		for (const { value } of MEASURED_DETAILS) {
			expect(details).toHaveTextContent(value);
		}
		for (const { value } of QUALITY_FIGURES) {
			expect(details).toHaveTextContent(value);
		}
		// The names an engineer would look for stay next to the plain words.
		for (const term of [
			"Precision@10",
			"Recall@24",
			"F1@24",
			"nDCG@10",
			"MRR",
			"MAP",
		]) {
			expect(details).toHaveTextContent(term);
		}
		expect(within(details).getByText(/trec_eval/)).toBeInTheDocument();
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
