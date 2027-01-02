// Build guard: refuse to build if any product in the signed catalog lacks its picture.
//
// Every product's `image_url` is `/images/<picture>.svg`, and the products of a shelf
// share a few pictures. Each picture must be (1) signed into the committed bundle and
// (2) present in public/images, which is what the static origin serves. Lose either
// and a shopper sees a broken tile while every other check stays green. This reads the
// products straight out of the signed bundle (latest -> manifest -> zstd chunks,
// sha256-checked), so it checks what actually ships, not a list someone keeps by hand.
//
// Runs as part of `prebuild`, so every production build (Pages, CI, the offline
// e2e lane) fails here first. Paths are env-overridable for tests:
//   PRODUCT_IMAGES_CATALOG_DIR  the bundle origin dir (default: the committed one)
//   PRODUCT_IMAGES_DIR          the static images dir (default: public/images)
// EDGERECO_IMAGE_MODE=remote skips the check: that bundle has no local cards.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	databasesIn,
	queryDatabase,
	readManifest,
	readSigned,
} from "./signed-catalog.mjs";

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_CATALOG_DIR = resolve(
	APP_DIR,
	"..",
	"..",
	"backend",
	"examples",
	"catalog",
);
export const PUBLIC_IMAGES_DIR = join(APP_DIR, "public", "images");

/** Only a plain file name under /images/ counts as a local card. */
const LOCAL_IMAGE = /^\/images\/([A-Za-z0-9._-]+)$/u;

/** Every picture in use: how many products have it, and the id of one of them. */
const PICTURES =
	"SELECT min(id) AS id, image_url, count(*) AS products FROM products GROUP BY image_url";

function readProducts(catalogDir, manifest) {
	const listed = manifest.get("products.jsonl");
	if (listed !== undefined) {
		const lines = readSigned(catalogDir, listed).toString("utf8").split("\n");
		const rows = lines.filter((line) => line.trim()).map((l) => JSON.parse(l));
		return { productCount: rows.length, rows };
	}
	const pictures = databasesIn(manifest).flatMap((entry) =>
		queryDatabase(catalogDir, entry, PICTURES),
	);
	return {
		productCount: pictures.reduce((sum, { products }) => sum + products, 0),
		rows: [...new Map(pictures.map((row) => [row.image_url, row])).values()],
	};
}

function problemFor(product, manifest, imagesDir) {
	const url = product.image_url ?? "";
	const match = LOCAL_IMAGE.exec(url);
	if (match === null) {
		return `${product.id}: image_url ${JSON.stringify(url)} is not a local /images/ path`;
	}
	const name = match[1];
	// Raster photos are an origin asset, never signed (see publish.py); cards are.
	if (name.endsWith(".svg") && !manifest.has(`images/${name}`)) {
		return `${product.id}: images/${name} is not signed into the bundle`;
	}
	if (!existsSync(join(imagesDir, name))) {
		return `${product.id}: ${url} is not in the static images dir`;
	}
	return null;
}

/** Every reason a shipped product would show a broken picture; empty means none. */
export function findProductImageProblems({ catalogDir, imagesDir }) {
	const manifest = readManifest(catalogDir);
	const { productCount, rows } = readProducts(catalogDir, manifest);
	if (productCount === 0) {
		return { productCount: 0, problems: ["the bundle lists no products"] };
	}
	const problems = rows
		.map((p) => problemFor(p, manifest, imagesDir))
		.filter((p) => p !== null);
	return { productCount, problems };
}

function main() {
	if ((process.env.EDGERECO_IMAGE_MODE ?? "local") === "remote") {
		// REMOTE bundles keep the catalog's own CDN urls; there are no local cards.
		process.stdout.write(
			">> product images: remote mode, no local cards to check\n",
		);
		return;
	}
	const { productCount, problems } = findProductImageProblems({
		catalogDir: process.env.PRODUCT_IMAGES_CATALOG_DIR ?? DEFAULT_CATALOG_DIR,
		imagesDir: process.env.PRODUCT_IMAGES_DIR ?? PUBLIC_IMAGES_DIR,
	});
	if (problems.length > 0) {
		process.stderr.write(
			`!! ${problems.length} of ${productCount} products have no servable picture:\n` +
				`${problems.map((p) => `   ${p}`).join("\n")}\n` +
				"!! regenerate with backend/scripts/build_1m_catalog.py\n",
		);
		process.exit(1);
	}
	process.stdout.write(
		`>> product images: ${productCount}/${productCount} present\n`,
	);
}

// Import-safe for tests: only run when executed directly.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main();
}
