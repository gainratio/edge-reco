// Does a product hold the words a shopper typed? Names are compared as people write them
// from memory. Mirrored in backend reco/word_match.py.

import type { Product } from "./domain";

/**
 * Split text into words as the keyword index does: SQLite FTS5
 * `unicode61 remove_diacritics 2 tokenchars "-'"` folds case and the accents of
 * Latin letters, and splits on anything that is not a letter, digit, '-' or "'".
 * relevanceExport.test.ts proves it against FTS5 over a whole catalogue.
 */
export function ftsTokens(text: string): ReadonlyArray<string> {
	return text
		.toLowerCase()
		.normalize("NFD")
		.replace(/([a-z])[\u0300-\u0331]+/gu, "$1")
		.normalize("NFC")
		.split(/[^\p{L}\p{N}'-]+/u)
		.filter((token) => token.length > 0);
}

/** `text` with the apostrophe a phone types, and its look-alikes, as the plain one. */
export function straightApostrophes(text: string): string {
	return text.replace(/[\u2018\u2019\u02bc\u00b4`]/gu, "'");
}

/** The words of a name written from memory: "Women's Kink-Free" and "womens kink free" agree. */
function remembered(text: string): ReadonlyArray<string> {
	return ftsTokens(
		straightApostrophes(text)
			.replaceAll("'", "")
			.replaceAll("-", " ")
			.replaceAll("&", " and "),
	);
}

/** Read `query` once, then ask of each product whether that is its whole name, in order. */
export function isWholeName(query: string): (product: Product) => boolean {
	const typed = remembered(query).join(" ");
	return ({ title }) => remembered(title).join(" ") === typed;
}

/** Read `words` once, then ask of each product whether its name and brand hold them all. */
export function holdsEveryWord(words: string): (product: Product) => boolean {
	const wanted = remembered(words);
	return ({ title, brand }) => {
		const held = new Set(remembered(`${title} ${brand}`));
		return wanted.every((word) => held.has(word));
	};
}
