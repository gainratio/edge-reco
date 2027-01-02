/**
 * The search shown on the front page, copied from the demo store: the words typed,
 * and the first three products the store showed, with name, price and picture exactly
 * as they appear there. The brands are made up.
 *
 * tests/e2e-c1/search-quality.spec.ts makes the same search in the real store and
 * fails when the first three products are no longer these. Then pick a search again:
 * no word of it may be in the product names (Landing.test.tsx checks that), because
 * the card says so.
 */
export const LANDING_EXAMPLE = {
	query: "pests are ruining my yard",
	results: [
		{
			title:
				"Greenhollow Outdoor Critter Repeller | 2-Pack | Motion Activated | Solar Powered",
			price: "$39.99",
			image: "/images/NB-00382.svg",
		},
		{
			title:
				"Loamsley Ultrasonic Deer Repeller | 4-Pack | Flashing Light | Solar Powered",
			price: "$35.99",
			image: "/images/NB-00384.svg",
		},
		{
			title:
				"Greenhollow Solar Animal Repeller | 2-Pack | Flashing Light | Solar Powered",
			price: "$32.99",
			image: "/images/NB-00380.svg",
		},
	],
} as const;
