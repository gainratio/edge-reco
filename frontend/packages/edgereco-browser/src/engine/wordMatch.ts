// Does a product hold the words a shopper typed? The ranking signal that neither
// fused list carries. Mirrored in backend reco/word_match.py.

import type { Product } from "./domain";

/**
 * Split text into words exactly as the keyword index does: SQLite FTS5
 * `unicode61 remove_diacritics 2 tokenchars "-'"` folds case and accents and
 * splits on anything that is not a letter, digit, '-' or "'".
 * relevanceExport.test.ts proves it against FTS5 over a whole catalogue.
 */
export function ftsTokens(text: string): ReadonlyArray<string> {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.split(/[^\p{L}\p{N}'-]+/u)
		.filter((token) => token.length > 0);
}

/** `text` with the apostrophe a phone types, and its look-alikes, as the plain one. */
export function straightApostrophes(text: string): string {
	return text.replace(/[\u2018\u2019\u02bc\u00b4`]/gu, "'");
}

/**
 * Words that do not tell products apart. First Lucene's default English stop words: "table
 * for outside" must not prefer a table fan to a patio table because its name says "for".
 * Then the words people ask with: "please show me the zager guitar" is about a guitar.
 * "Can" is not among them, because it is also a thing to buy ("trash can").
 * Mirrored in backend reco/word_match.py, where a test compares the two.
 */
const STOP_WORDS: ReadonlySet<string> = new Set(
	ftsTokens(
		"a an and are as at be but by for if in into is it no not of on or such " +
			"that the their then there these they this to was will with " +
			"please show find get give buy want need looking like help recommend " +
			"could would do does have what which where who how " +
			"i i'm i'd me my we our you your some any",
	),
);

/** The words of `query` that can tell one product from another, each once. */
export function contentWords(query: string): ReadonlyArray<string> {
	return [...new Set(ftsTokens(query))].filter((word) => !STOP_WORDS.has(word));
}

/** What the words typed say about one product. */
export interface WordMatch {
	/** Its name or brand holds each content word, and there is at least one. */
	readonly everyWord: boolean;
	/** They are the product's whole name, in order. */
	readonly wholeName: boolean;
}

/** `text` as one writes a name from memory: "Kink-Free" and "kink free" are the same. */
function remembered(text: string): string {
	return straightApostrophes(text).replaceAll("-", " ");
}

/** Read `query` once, then ask of each product which of its words were typed. */
export function matchWords(query: string): (product: Product) => WordMatch {
	const typed = ftsTokens(remembered(query)).join(" ");
	const words = contentWords(remembered(query));
	return ({ title, brand }) => {
		const name = ftsTokens(remembered(title));
		const held = new Set([...name, ...ftsTokens(remembered(brand))]);
		return {
			everyWord: words.length > 0 && words.every((word) => held.has(word)),
			wholeName: name.join(" ") === typed,
		};
	};
}
