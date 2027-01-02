// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Product } from "./domain";
import { holdsEveryWord, isWholeName, straightApostrophes } from "./wordMatch";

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

/** A name as published, and the same name as people write it from memory. */
const FROM_MEMORY: ReadonlyArray<readonly [string, string]> = [
	["Women's Trail Shoe", "women\u2019s trail shoe"],
	["Women\u2019s Trail Shoe", "womens trail shoe"],
	["Kink-Free Garden Hose", "kink free garden hose"],
	["Kink Free Garden Hose", "kink-free garden hose"],
	["Salt & Pepper Mill", "salt and pepper mill"],
];

describe("straightApostrophes", () => {
	it("reads the apostrophe a phone types, and its look-alikes, as the plain one", () => {
		expect(
			straightApostrophes("Women\u2019s \u2018best\u2018 a\u02bc b\u00b4 c`"),
		).toBe("Women's 'best' a' b' c'");
	});
});

describe("holdsEveryWord", () => {
	it.each(["dog crate", "CRATE barnaby", "metal crate talvi"])(
		"finds %j in the name and brand",
		(words) => {
			expect(holdsEveryWord(words)(CRATE)).toBe(true);
		},
	);

	it.each(["dog crate 36 inch", "metal dog crete", "a crate for the dog"])(
		"misses when one word of %j is not there, however small",
		(words) => {
			expect(holdsEveryWord(words)(CRATE)).toBe(false);
		},
	);

	it.each(["pet crate", "indoor crate", "travel crate"])(
		"does not take %j from the category, tags or description, which many products share",
		(words) => {
			expect(holdsEveryWord(words)(CRATE)).toBe(false);
		},
	);

	it.each(FROM_MEMORY)("knows %j by %j", (title, words) => {
		expect(holdsEveryWord(words)({ ...CRATE, title })).toBe(true);
	});
});

describe("isWholeName", () => {
	it.each([CRATE.title, "barnaby wags metal dog crate, 30 inch, with divider"])(
		"knows the name however it is cased and punctuated: %s",
		(query) => {
			expect(isWholeName(query)(CRATE)).toBe(true);
		},
	);

	it.each([
		"Barnaby Wags Metal Dog Crate",
		"Metal Dog Crate Barnaby Wags 30 inch With Divider",
	])("is not part of a name, nor its words in another order: %s", (query) => {
		expect(isWholeName(query)(CRATE)).toBe(false);
	});

	it.each(FROM_MEMORY)("knows %j by %j", (title, query) => {
		expect(isWholeName(query)({ ...CRATE, title })).toBe(true);
	});
});
