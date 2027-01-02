import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Footer } from "./Footer";

afterEach(cleanup);

const footerText = () => screen.getByRole("contentinfo").textContent ?? "";

describe("Footer", () => {
	it("says in plain words what EdgeReco is and where the searching happens", () => {
		render(<Footer />);
		expect(footerText()).toMatch(/free, open-source software/i);
		expect(footerText()).toMatch(/in your own browser/i);
		expect(footerText()).not.toMatch(
			/substrate|backend|brain|execute|browser tab|in the tab|engine|screening/i,
		);
	});

	it("says that nothing in the demo store is for sale", () => {
		render(<Footer />);
		expect(footerText()).toContain("Nothing in the demo store is for sale.");
	});

	it("credits the catalog data source for attribution", () => {
		render(<Footer />);
		expect(screen.getByText(/Product data:/i)).toBeInTheDocument();
	});

	// The three live sites used to link only to themselves, so nothing on the
	// open web pointed at edge-reco.com and its pages sat crawled-but-unindexed.
	// A crawler follows an <a href>; it does not follow a sitemap into a domain
	// nobody links to. The last five are the outbound edges that fix that.
	it.each([
		["About EdgeReco", "https://open-source.gainratio.com/edge-reco/"],
		["EdgeReco on GitHub", "https://github.com/gainratio/edge-reco"],
		["EdgeProc on GitHub", "https://github.com/gainratio/edge-proc"],
		["How the search works", "/on-device-search"],
		["What is EdgeProc?", "/edgeproc"],
		["Questions and answers", "/faq"],
		["All our projects", "https://open-source.gainratio.com/"],
		[/^AML-Filter/, "https://aml-filter.com/"],
		[/^AlmaMesh/, "https://almamesh.com/"],
		["All our code on GitHub", "https://github.com/gainratio"],
	])("links %s to %s", (name, href) => {
		render(<Footer />);
		expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
	});
});
