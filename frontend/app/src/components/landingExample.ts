/**
 * The search shown on the front page, copied from the demo store: the words typed,
 * and the first three products the store showed, with name, price and picture exactly
 * as they appear there. The brands are made up.
 *
 * tests/e2e-c1/search-quality.spec.ts makes the same search in the real store and
 * fails when the first three products are no longer these. Then pick a search again:
 * its words must not be in the product names (Landing.test.tsx checks that), because
 * the card says that EdgeReco went by what the words mean.
 */
export const LANDING_EXAMPLE = {
	query: "my husband snores",
	results: [
		{
			title:
				"Wellspire Anti Snoring Nasal Dilators | Adjustable | Reusable | 8-Pack",
			price: "$26.99",
			image: "/images/NB-00183.svg",
		},
		{
			title:
				"Calmora Snore Stopper Chin Strap | Adjustable | Reusable | 8-Pack",
			price: "$25.99",
			image: "/images/NB-00181.svg",
		},
		{
			title: "Purevane Snore Stopper Chin Strap | 4 Sizes | Reusable | Single",
			price: "$26.99",
			image: "/images/NB-00184.svg",
		},
	],
} as const;
