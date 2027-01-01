/**
 * The search shown on the front page, copied from the demo store: the words a
 * shopper typed and the first three products the store showed for them. The
 * brands are made up. tests/e2e-c1/search-quality.spec.ts runs the same search in
 * the real store and fails if the first three results are no longer these.
 */
export const LANDING_EXAMPLE = {
	query: "bed for an old dog",
	results: [
		{
			title: "Barkhaven Orthopedic Dog Bed",
			options: "Medium | Waterproof Liner | Cream",
			price: "$63.99",
		},
		{
			title: "Whiskerwell Bolster Dog Bed",
			options: "Extra Large | Removable Cover | Gray",
			price: "$31.99",
		},
		{
			title: "Pawvista Orthopedic Dog Bed",
			options: "Large | Waterproof Liner | Gray",
			price: "$41.99",
		},
	],
} as const;
