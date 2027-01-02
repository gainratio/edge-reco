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

/** What the words typed say about one product. */
export interface WordMatch {
	/** The product's indexed text holds all of them, and there are at least two. */
	readonly everyWord: boolean;
	/** They are the product's whole name, in order. */
	readonly wholeName: boolean;
}

/** Read `query` once, then ask of each product which of its words were typed. */
export function matchWords(query: string): (product: Product) => WordMatch {
	const typed = ftsTokens(query);
	const words = new Set(typed);
	const name = typed.join(" ");
	return ({ title, category, tags, brand }) => {
		const held = new Set(
			ftsTokens([title, category, ...tags, brand].join(" ")),
		);
		return {
			everyWord: words.size > 1 && typed.every((word) => held.has(word)),
			wholeName: ftsTokens(title).join(" ") === name,
		};
	};
}
