// @vitest-environment jsdom
/// <reference types="node" />
//
// One statement says where the demo products come from, and every page repeats it word
// for word. It lives in catalog-attribution.json. Whether it is TRUE is checked against
// the signed bundle, in backend/tests/unit/test_demo_data_wording.py.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import attribution from "./catalog-attribution.json";
import { Footer } from "./components/Footer";

afterEach(cleanup);

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

const PAGES_WITH_THE_STATEMENT = ["NOTICE", "README.md", "docs/USAGE.md"];

/** What these pages kept saying while the bundle shipped products built from real listings. */
const ALL_INVENTED =
	/every brand and product|synthetic (products|storefront)|no\s+third-party dataset/i;

describe("every page says the same thing about the demo products", () => {
	it("the storefront footer shows the statement", () => {
		render(<Footer />);
		expect(
			screen.getByText(`Product data: ${attribution.statement}`),
		).toBeInTheDocument();
	});

	it.each(PAGES_WITH_THE_STATEMENT)("%s repeats the statement", (path) => {
		expect(read(path)).toContain(attribution.statement);
	});

	it.each([
		...PAGES_WITH_THE_STATEMENT,
		"docs/QUICKSTART.md",
		"frontend/README.md",
		"frontend/app/src/locales/en/common.json",
	])("%s does not call every product invented", (path) => {
		expect(read(path)).not.toMatch(ALL_INVENTED);
	});
});
