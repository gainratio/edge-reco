/**
 * The language model, by far the biggest file of a first search. The model library keeps
 * it in the browser's cache under this address (cold-blocked.spec.ts checks that).
 */
export const MODEL_FILE =
	"/models/Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx";

/** Whether the next search has to download the files that do the searching. */
export async function firstSearchDownloads(): Promise<boolean> {
	return (await caches.match(MODEL_FILE)) === undefined;
}
