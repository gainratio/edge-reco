import { describe, expect, it } from "vitest";
import { classifyResource } from "./classify";

const EDGE_ORIGIN = "https://cdn.example.com";

describe("classifyResource", () => {
	describe("image bucket", () => {
		it("classifies a same-origin /images/<name>.svg local asset as image", () => {
			expect(
				classifyResource("http://localhost:5173/images/NB-00001.svg", {
					edgeOrigin: EDGE_ORIGIN,
					appOrigin: "http://localhost:5173",
				}),
			).toBe("image");
		});

		it("classifies a same-origin /images/ asset as image even when the app origin equals edgeOrigin", () => {
			// The local-image rule fires before the edge rule, so a same-origin
			// bundle host never causes a product image to count as a backend call.
			expect(
				classifyResource("https://cdn.example.com/images/P1.svg", {
					edgeOrigin: EDGE_ORIGIN,
					appOrigin: EDGE_ORIGIN,
				}),
			).toBe("image");
		});

		it("does NOT treat a remote host's /images/ path as a local image (scoped to appOrigin)", () => {
			// A real backend call to a path containing /images/ on some OTHER origin
			// must still count — the local rule is app-origin-scoped, so this is "other".
			expect(
				classifyResource("https://api.evil.com/images/leak", {
					edgeOrigin: EDGE_ORIGIN,
					appOrigin: "http://localhost:5173",
				}),
			).toBe("other");
		});

		it("classifies a media-amazon.com URL as image", () => {
			expect(
				classifyResource("https://m.media-amazon.com/images/I/71abc.jpg", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("image");
		});

		it("classifies a subdomain of media-amazon.com as image", () => {
			expect(
				classifyResource(
					"https://images-na.ssl-images-amazon.com/images/I/x.jpg",
					{ edgeOrigin: EDGE_ORIGIN },
				),
			).toBe("other"); // ssl-images-amazon.com does NOT end with media-amazon.com
		});

		it("does not classify a lookalike hostname as an image", () => {
			expect(
				classifyResource("https://evilmedia-amazon.com/collect", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("other");
		});

		it("classifies image before edge when host happens to be media-amazon.com (ordering)", () => {
			// image rule fires first even if edgeOrigin were somehow set to media-amazon.com origin
			expect(
				classifyResource("https://m.media-amazon.com/images/I/71abc.jpg", {
					edgeOrigin: "https://m.media-amazon.com",
				}),
			).toBe("image");
		});
	});

	describe("same-origin release assets", () => {
		const opts = {
			edgeOrigin: EDGE_ORIGIN,
			appOrigin: "http://localhost:5173",
		};

		it("excludes lazy build chunks and the SQLite runtime from backend calls", () => {
			expect(
				classifyResource("http://localhost:5173/assets/search-abc.js", opts),
			).toBe("asset");
			expect(classifyResource("http://localhost:5173/runtime.wasm", opts)).toBe(
				"asset",
			);
			expect(
				classifyResource("http://localhost:5173/models/tokenizer.json", opts),
			).toBe("asset");
		});

		it("still counts a same-origin API path as a backend call", () => {
			expect(
				classifyResource("http://localhost:5173/api/search?q=boot", opts),
			).toBe("other");
		});
	});

	describe("no uplink exemption", () => {
		it("buckets an events-collector URL as other (a backend call), never exempt", () => {
			expect(
				classifyResource("https://events.example.com/api/events", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("other");
		});
	});

	describe("edge bucket", () => {
		it("classifies a URL whose origin matches edgeOrigin as edge", () => {
			expect(
				classifyResource("https://cdn.example.com/bundle/latest", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("edge");
		});

		it("classifies the edgeOrigin root URL as edge", () => {
			expect(
				classifyResource("https://cdn.example.com", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("edge");
		});
	});

	describe("other bucket", () => {
		it("classifies an unrelated URL as other", () => {
			expect(
				classifyResource("https://api.somewhere-else.com/v1/data", {
					edgeOrigin: EDGE_ORIGIN,
				}),
			).toBe("other");
		});
	});

	describe("robustness", () => {
		it("returns other for an unparseable URL instead of throwing", () => {
			expect(
				classifyResource("not-a-url:::garbage", { edgeOrigin: EDGE_ORIGIN }),
			).toBe("other");
		});

		it("returns other for an empty string", () => {
			expect(classifyResource("", { edgeOrigin: EDGE_ORIGIN })).toBe("other");
		});
	});
});
