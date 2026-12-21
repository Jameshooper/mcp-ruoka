import { fetchWithRetry } from "./http-retry.ts";

export const ORIGIN = "https://www.s-kaupat.fi";
const API_URL = "https://api.s-kaupat.fi/";
const API_TIMEOUT = 15_000;
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const MAX_CONCURRENT = 6;
// Inserted into the query text, so only plain digits are allowed
const ID_RE = /^\d+$/;

export function isValidId(id: string): boolean {
	return ID_RE.test(id);
}

let active = 0;
const waiters: Array<() => void> = [];

async function acquire(): Promise<void> {
	if (active < MAX_CONCURRENT) {
		active++;
		return;
	}
	await new Promise<void>((resolve) => waiters.push(resolve));
}

function release(): void {
	const next = waiters.shift();
	if (next) next();
	else active--;
}

// The endpoint accepts plain GET queries from browser-like clients (a POST is rejected by its CDN).
// User text belongs in `variables`, never in the query itself.
export function requestApi(query: string, variables?: Record<string, unknown>): Promise<Response> {
	const url = new URL(API_URL);
	url.searchParams.set("query", query);
	if (variables) url.searchParams.set("variables", JSON.stringify(variables));

	return fetchWithRetry(url, {
		headers: {
			Origin: ORIGIN,
			Referer: `${ORIGIN}/`,
			"User-Agent": UA,
			Accept: "application/json",
		},
		signal: AbortSignal.timeout(API_TIMEOUT),
	});
}

export async function fetchProductFields(
	selection: string,
	ean: string,
	storeId: string,
): Promise<unknown> {
	if (!isValidId(ean) || !isValidId(storeId)) throw new Error("Invalid product or store ID");

	await acquire();
	try {
		const response = await requestApi(
			`{ product(id: "${ean}", storeId: "${storeId}", fallbackToGlobal: true, includeAgeLimitedByAlcohol: true) { ean storeId ${selection} } }`,
		);
		if (!response.ok) throw new Error(`S-Kaupat API HTTP ${response.status}`);
		return await response.json();
	} finally {
		release();
	}
}

export { memoizedLookup } from "./http-retry.ts";
