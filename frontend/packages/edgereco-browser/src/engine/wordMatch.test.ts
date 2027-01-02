// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Product } from "./domain";
import { matchWords } from "./wordMatch";

const CRATE: Product = {
	id: "crate-30",
	title: "Barnaby Wags Métal Dog Crate | 30 inch | With Divider",
	description: "Folds flat for travel.",
	category: "Pet Supplies",
	subcategories: ["Dog Crates"],
	tags: ["dog-crates", "indoor"],
	brand: "Barnaby Wags",
	price: null,
	currency: "USD",
	popularity_score: 0,
	freshness_score: 0,
	image_url: "",
	url: "",
	attributes: {},
};

describe("matchWords", () => {
	it("finds every word typed across the name, category, tags and brand", () => {
		for (const query of [
			"dog crate",
			"CRATE barnaby",
			"metal crate",
			"pet crate",
			"indoor dog-crates",
		]) {
			expect(matchWords(query)(CRATE).everyWord, query).toBe(true);
		}
	});

	it("does not count a word the keyword index never sees", () => {
		expect(matchWords("dog travel")(CRATE).everyWord).toBe(false);
	});

	it("misses when one word is absent or mistyped", () => {
		expect(matchWords("dog crate 36 inch")(CRATE).everyWord).toBe(false);
		expect(matchWords("metal dog crete")(CRATE).everyWord).toBe(false);
	});

	it("says nothing about a lone word, which the keyword ranking already covers", () => {
		expect(matchWords("crate")(CRATE).everyWord).toBe(false);
		expect(matchWords("crate Crate")(CRATE).everyWord).toBe(false);
	});

	it("knows the whole name however it is cased and punctuated", () => {
		const typed = "barnaby wags metal dog crate, 30 inch, with divider";
		expect(matchWords(CRATE.title)(CRATE).wholeName).toBe(true);
		expect(matchWords(typed)(CRATE).wholeName).toBe(true);
	});

	it("does not take part of a name, or its words in another order, for the name", () => {
		expect(matchWords("Barnaby Wags Metal Dog Crate")(CRATE).wholeName).toBe(
			false,
		);
		expect(
			matchWords("Metal Dog Crate Barnaby Wags 30 inch With Divider")(CRATE)
				.wholeName,
		).toBe(false);
	});
});
