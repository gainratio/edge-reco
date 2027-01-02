// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Product } from "./domain";
import { contentWords, matchWords, straightApostrophes } from "./wordMatch";

const CRATE: Product = {
	id: "crate-30",
	title: "Barnaby Wags Métal Dog Crate | 30 inch | With Divider",
	description: "Folds flat for travel.",
	category: "Pet Supplies",
	subcategories: ["Dog Crates"],
	tags: ["dog-crates", "indoor"],
	brand: "Talvi & Mond",
	price: null,
	currency: "USD",
	popularity_score: 0,
	freshness_score: 0,
	image_url: "",
	url: "",
	attributes: {},
};

describe("straightApostrophes", () => {
	it("reads the apostrophe a phone types, and its look-alikes, as the plain one", () => {
		expect(
			straightApostrophes("Women\u2019s \u2018best\u2018 a\u02bc b\u00b4 c`"),
		).toBe("Women's 'best' a' b' c'");
	});
});

describe("contentWords", () => {
	it("are the words typed, each once, without the little ones", () => {
		expect(contentWords("A hose for the Garden hose")).toEqual([
			"hose",
			"garden",
		]);
		expect(contentWords("with the")).toEqual([]);
	});

	it("leave out the words people ask with", () => {
		expect(contentWords("Please show me the Zager guitar")).toEqual([
			"zager",
			"guitar",
		]);
		expect(contentWords("I'm looking for some cat toys")).toEqual([
			"cat",
			"toys",
		]);
	});

	it("keep a word that is also a thing to buy", () => {
		expect(contentWords("trash can")).toEqual(["trash", "can"]);
	});
});

describe("matchWords", () => {
	it("finds every word typed in the name and brand", () => {
		for (const query of ["dog crate", "CRATE barnaby", "metal crate talvi"]) {
			expect(matchWords(query)(CRATE).everyWord, query).toBe(true);
		}
	});

	it("does not ask a name for little words", () => {
		expect(matchWords("a crate for the dog")(CRATE).everyWord).toBe(true);
	});

	it("does not count the category, tags or description, which say nothing of this product alone", () => {
		for (const query of ["pet crate", "indoor crate", "travel crate"]) {
			expect(matchWords(query)(CRATE).everyWord, query).toBe(false);
		}
	});

	it("misses when one word is absent or mistyped", () => {
		expect(matchWords("dog crate 36 inch")(CRATE).everyWord).toBe(false);
		expect(matchWords("metal dog crete")(CRATE).everyWord).toBe(false);
	});

	it("counts a lone word, and says no when nothing but little words was typed", () => {
		expect(matchWords("crate")(CRATE).everyWord).toBe(true);
		expect(matchWords("with a crate")(CRATE).everyWord).toBe(true);
		expect(matchWords("with")(CRATE).everyWord).toBe(false);
		expect(matchWords("")(CRATE).everyWord).toBe(false);
	});

	it("reads any apostrophe in a name as the plain one", () => {
		const women = { ...CRATE, title: "Women\u2019s Trail Shoe" };
		expect(matchWords("women's shoe")(women).everyWord).toBe(true);
		expect(matchWords("women's trail shoe")(women).wholeName).toBe(true);
	});

	it("reads a hyphen as a space, in the name and in what was typed", () => {
		const hose = { ...CRATE, title: "Kink-Free Garden Hose" };
		expect(matchWords("kink free hose")(hose).everyWord).toBe(true);
		expect(matchWords("kink free garden hose")(hose).wholeName).toBe(true);
		expect(matchWords("with-divider")(CRATE).everyWord).toBe(true);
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
