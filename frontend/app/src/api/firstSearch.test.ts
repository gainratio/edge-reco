import { afterEach, describe, expect, it, vi } from "vitest";
import { firstSearchDownloads, MODEL_FILE } from "./firstSearch";

afterEach(() => vi.unstubAllGlobals());

describe("firstSearchDownloads", () => {
	it("is true until the browser has the language model", async () => {
		const saved = new Map<string, Response>();
		vi.stubGlobal("caches", { match: async (url: string) => saved.get(url) });
		expect(await firstSearchDownloads()).toBe(true);
		saved.set(MODEL_FILE, new Response());
		expect(await firstSearchDownloads()).toBe(false);
	});
});
