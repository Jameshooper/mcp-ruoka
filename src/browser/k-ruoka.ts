import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { Product, SearchResult, Store } from "../types.ts";
import { getBuildNumber, getPage, resetSession } from "./session.ts";

const API_TIMEOUT = 30_000;

const BlockedResponseSchema = z.object({
	_blocked: z.literal(true),
	_status: z.number(),
	_body: z.string(),
});

const ApiProductSchema = z.object({
	id: z.string(),
	product: z.object({
		ean: z.string(),
		localizedName: z.object({ finnish: z.string() }),
		images: z.array(z.string()).optional(),
		mobilescan: z
			.object({
				pricing: z
					.object({
						normal: z
							.object({
								price: z.number(),
								unitPrice: z
									.object({
										value: z.number(),
										unit: z.string(),
										contentSize: z.number(),
									})
									.optional(),
							})
							.optional(),
					})
					.optional(),
			})
			.optional(),
		brand: z.object({ name: z.string() }).optional(),
		category: z
			.object({
				localizedName: z.object({ finnish: z.string() }).optional(),
			})
			.optional(),
	}),
});

const ApiSearchResponseSchema = z.object({
	result: z.array(ApiProductSchema).optional(),
	error: z.object({ message: z.string() }).optional(),
});

const SearchEvalResultSchema = z.union([BlockedResponseSchema, ApiSearchResponseSchema]);
type SearchEvalResult = z.infer<typeof SearchEvalResultSchema>;

const ApiStoreSchema = z.object({
	id: z.string(),
	name: z.string(),
	chain: z.string(),
	chainName: z.string(),
	location: z.string(),
	isWebStore: z.boolean(),
});

const ApiStoresResponseSchema = z.object({
	results: z.array(ApiStoreSchema).optional(),
});

const StoresEvalResultSchema = z.union([BlockedResponseSchema, ApiStoresResponseSchema]);
type StoresEvalResult = z.infer<typeof StoresEvalResultSchema>;

function isBlocked(
	data: SearchEvalResult | StoresEvalResult,
): data is z.infer<typeof BlockedResponseSchema> {
	return "_blocked" in data;
}

function parseProduct(item: z.infer<typeof ApiProductSchema>): Product {
	const p = item.product;
	const pricing = p.mobilescan?.pricing?.normal;
	const unitPrice = pricing?.unitPrice;

	return {
		name: p.localizedName.finnish,
		price: pricing?.price ?? null,
		unitPrice: unitPrice
			? `${unitPrice.value.toFixed(2).replace(".", ",")} €/${unitPrice.unit}`
			: null,
		id: p.ean,
		imageUrl: p.images?.[0] ?? null,
		brand: p.brand?.name ?? null,
		category: p.category?.localizedName?.finnish ?? null,
	};
}

const OFFER_KEY_RE = /discount|offer|batch|campaign|plussa|lowest/i;
const MAX_OFFER_SAMPLES = 5;
let offerSamples = 0;

// K-Ruoka's offer fields are not read yet: the site refuses every address except a home
// connection, so their format has never been seen. A few real examples in the log are enough to
// add them without guessing at prices.
function logOfferSample(raw: unknown): void {
	const items = z.object({ result: z.array(z.unknown()) }).safeParse(raw);
	for (const item of items.data?.result ?? []) {
		if (offerSamples >= MAX_OFFER_SAMPLES) return;
		const found: Record<string, unknown> = {};
		JSON.stringify(item, (key, value) => {
			if (OFFER_KEY_RE.test(key) && value) found[key] = value;
			return value;
		});
		if (Object.keys(found).length === 0) continue;
		offerSamples++;
		logger.info(
			{ sample: JSON.stringify(found).slice(0, 2000) },
			"K-Ruoka offer fields (not used yet)",
		);
	}
}

async function fetchSearchApi(
	query: string,
	storeId: string,
	limit: number,
): Promise<SearchEvalResult> {
	const page = await getPage();
	const buildNumber = getBuildNumber();

	const raw = await page.evaluate(
		async ({
			query,
			storeId,
			limit,
			buildNumber,
			timeout,
		}: {
			query: string;
			storeId: string;
			limit: number;
			buildNumber: string;
			timeout: number;
		}) => {
			const params = new URLSearchParams({
				offset: "0",
				language: "fi",
				storeId,
				limit: String(limit),
				discountFilter: "false",
				isTosTrOffer: "false",
			});
			const res = await fetch(`/kr-api/v2/product-search/${encodeURIComponent(query)}?${params}`, {
				method: "POST",
				headers: {
					accept: "application/json",
					"x-k-build-number": buildNumber,
				},
				signal: AbortSignal.timeout(timeout),
			});
			const body = await res.text();
			if (res.status === 403 || body.includes("cf-challenge")) {
				return { _blocked: true, _status: res.status, _body: body };
			}
			try {
				return JSON.parse(body);
			} catch {
				return { _blocked: true, _status: res.status, _body: body };
			}
		},
		{ query, storeId, limit, buildNumber, timeout: API_TIMEOUT },
	);

	logOfferSample(raw);
	try {
		return SearchEvalResultSchema.parse(raw);
	} catch (err) {
		logger.error({ err }, "Unexpected search API response shape");
		throw err;
	}
}

async function fetchStoresApi(): Promise<StoresEvalResult> {
	const page = await getPage();

	const raw = await page.evaluate(async (timeout: number) => {
		const res = await fetch("/kr-api/stores", { signal: AbortSignal.timeout(timeout) });
		const body = await res.text();
		if (res.status === 403 || body.includes("cf-challenge")) {
			return { _blocked: true, _status: res.status, _body: body };
		}
		try {
			return JSON.parse(body);
		} catch {
			return { _blocked: true, _status: res.status, _body: body };
		}
	}, API_TIMEOUT);

	try {
		return StoresEvalResultSchema.parse(raw);
	} catch (err) {
		logger.error({ err }, "Unexpected stores API response shape");
		throw err;
	}
}

export async function searchProducts(
	query: string,
	storeId: string,
	limit: number,
): Promise<SearchResult> {
	logger.info({ query, storeId, limit }, "K-Ruoka product search");

	let data = await fetchSearchApi(query, storeId, limit);

	if (isBlocked(data)) {
		logger.warn({ status: data._status }, "Cloudflare block on product search, resetting session");
		await resetSession();
		data = await fetchSearchApi(query, storeId, limit);
		if (isBlocked(data)) {
			throw new Error("Blocked by Cloudflare after session reset");
		}
	}

	const result = toSearchResult(data, query, storeId);
	logger.info({ query, resultCount: result.products.length }, "K-Ruoka search completed");
	return result;
}

function toSearchResult(
	data: z.infer<typeof ApiSearchResponseSchema>,
	query: string,
	storeId: string,
): SearchResult {
	if (data.error) {
		throw new Error(`K-Ruoka API error: ${data.error.message}`);
	}
	const products = (data.result ?? []).map(parseProduct);
	return { products, totalCount: products.length, query, storeId, chain: "k-ruoka" };
}

function toStores(data: z.infer<typeof ApiStoresResponseSchema>, city?: string): Store[] {
	const stores: Store[] = (data.results ?? [])
		.filter((s) => s.isWebStore)
		.map((s) => ({ id: s.id, name: s.name, chain: "k-ruoka" as const, location: s.location }));
	if (!city) return stores;
	const lower = city.toLowerCase();
	return stores.filter((s) => s.location.toLowerCase().includes(lower));
}

// What the site's own fetch returned (or the block marker), read without a browser; exported so
// saved responses can be checked offline
export function parseSearchResponse(raw: unknown, query: string, storeId: string): SearchResult {
	const data = SearchEvalResultSchema.parse(raw);
	if (isBlocked(data)) throw new Error(`Blocked by Cloudflare (HTTP ${data._status})`);
	return toSearchResult(data, query, storeId);
}

export function parseStoresResponse(raw: unknown, city?: string): Store[] {
	const data = StoresEvalResultSchema.parse(raw);
	if (isBlocked(data)) throw new Error(`Blocked by Cloudflare (HTTP ${data._status})`);
	return toStores(data, city);
}

export async function getStores(city?: string): Promise<Store[]> {
	logger.info({ city: city ?? "all" }, "Fetching K-Ruoka stores");

	let data = await fetchStoresApi();

	if (isBlocked(data)) {
		logger.warn({ status: data._status }, "Cloudflare block on stores fetch, resetting session");
		await resetSession();
		data = await fetchStoresApi();
		if (isBlocked(data)) {
			throw new Error("Blocked by Cloudflare after session reset");
		}
	}

	const stores = toStores(data, city);

	logger.info({ city: city ?? "all", storeCount: stores.length }, "K-Ruoka stores fetched");

	return stores;
}
