import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { Product, ProductOffer, SearchResult, Store } from "../types.ts";

const BASE_URL = "https://www.alko.fi";
const API_TIMEOUT = 15_000;
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Alko guest sessions expire after ~30 minutes
const SESSION_REFRESH_MS = 25 * 60 * 1000;

let sessionCookies: string | null = null;
let sessionCreatedAt = 0;
let bootstrapPromise: Promise<void> | null = null;

const CsrfResponseSchema = z.object({
	csrfToken: z.string(),
});

function collectSetCookies(res: Response, jar: Map<string, string>): void {
	for (const sc of res.headers.getSetCookie()) {
		const nameValue = sc.split(";")[0] ?? "";
		const eqIdx = nameValue.indexOf("=");
		if (eqIdx > 0) {
			jar.set(nameValue.substring(0, eqIdx).trim(), nameValue.substring(eqIdx + 1).trim());
		}
	}
}

function cookieHeader(jar: Map<string, string>): string {
	return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function bootstrapSession(): Promise<void> {
	logger.info("Bootstrapping Alko guest session");

	const csrfRes = await fetch(`${BASE_URL}/api/auth/csrf`, {
		headers: { "User-Agent": UA, Accept: "application/json" },
		signal: AbortSignal.timeout(API_TIMEOUT),
	});
	if (!csrfRes.ok) throw new Error(`Alko CSRF request failed: HTTP ${csrfRes.status}`);

	const { csrfToken } = CsrfResponseSchema.parse(await csrfRes.json());

	const jar = new Map<string, string>();
	collectSetCookies(csrfRes, jar);

	const loginRes = await fetch(`${BASE_URL}/api/auth/callback/credentials`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"User-Agent": UA,
			"Content-Type": "application/x-www-form-urlencoded",
			Cookie: cookieHeader(jar),
		},
		body: new URLSearchParams({
			redirect: "false",
			csrfToken,
			callbackUrl: `${BASE_URL}/fi/tuotteet`,
			json: "true",
		}),
		signal: AbortSignal.timeout(API_TIMEOUT),
	});

	if (loginRes.status >= 400) {
		throw new Error(`Alko guest login failed: HTTP ${loginRes.status}`);
	}
	collectSetCookies(loginRes, jar);

	if (!jar.has("__Secure-next-auth.session-token")) {
		throw new Error("Alko guest login did not return a session token");
	}

	sessionCookies = cookieHeader(jar);
	sessionCreatedAt = Date.now();

	logger.info("Alko guest session established");
}

async function ensureSession(): Promise<string> {
	if (!sessionCookies || Date.now() - sessionCreatedAt > SESSION_REFRESH_MS) {
		if (!bootstrapPromise) {
			bootstrapPromise = bootstrapSession().finally(() => {
				bootstrapPromise = null;
			});
		}
		await bootstrapPromise;
	}
	if (!sessionCookies) throw new Error("Alko session bootstrap failed");
	return sessionCookies;
}

export async function warmup(): Promise<void> {
	await ensureSession();
}

const defaultHeaders: Record<string, string> = {
	"User-Agent": UA,
	Accept: "application/json",
};

async function alkoFetch(
	url: string,
	method: string,
	headers?: Record<string, string>,
	body?: string,
): Promise<Response> {
	const cookies = await ensureSession();
	const response = await fetch(url, {
		method,
		headers: { ...defaultHeaders, Cookie: cookies, ...headers },
		body,
		signal: AbortSignal.timeout(API_TIMEOUT),
	});

	if (response.status === 401 || response.status === 403) {
		logger.warn({ status: response.status }, "Alko session expired, refreshing");
		sessionCookies = null;
		const freshCookies = await ensureSession();
		const retry = await fetch(url, {
			method,
			headers: { ...defaultHeaders, Cookie: freshCookies, ...headers },
			body,
			signal: AbortSignal.timeout(API_TIMEOUT),
		});
		if (retry.status === 401 || retry.status === 403) {
			throw new Error(`Alko API rejected request after session refresh: HTTP ${retry.status}`);
		}
		return retry;
	}

	return response;
}

const AlkoProductSchema = z.object({
	id: z.string(),
	name: z.string(),
	price: z.number().nullable(),
	abv: z.number().nullable().optional(),
	volume: z.number().nullable().optional(),
	countryName: z.string().nullable().optional(),
	productGroupName: z.array(z.string()).optional(),
	storeId: z.array(z.string()).optional(),
	campaign_start_date: z.string().nullish(),
	campaign_end_date: z.string().nullish(),
	lowest_30d_price: z.coerce.number().nullish().catch(null),
});

const ProductSearchResponseSchema = z.object({
	"@odata.count": z.number().optional(),
	value: z.array(AlkoProductSchema),
});

function buildImageUrl(sku: string): string {
	return `https://images.alko.fi/images/cs_srgb,f_auto,t_products/cdn/${sku}/${sku}.jpg`;
}

// Alko keeps a campaign's dates on the product long after it ended, so they decide, not their
// presence. It never says what the price was before.
function readOffer(item: z.infer<typeof AlkoProductSchema>): ProductOffer | null {
	const { campaign_start_date: start, campaign_end_date: end, lowest_30d_price: lowest } = item;
	const today = new Date().toISOString().slice(0, 10);
	if (!start || !end || start.slice(0, 10) > today || end.slice(0, 10) < today) return null;
	return {
		label: "Kampanja",
		validUntil: end.slice(0, 10),
		...(lowest != null && { lowest30DayPrice: lowest }),
	};
}

function mapProduct(item: z.infer<typeof AlkoProductSchema>): Product {
	// Alko API returns volume in liters (e.g., 0.75 for 750ml)
	const pricePerLiter =
		item.price != null && item.volume
			? `${(item.price / item.volume).toFixed(2).replace(".", ",")} \u20AC/l`
			: null;

	const offer = readOffer(item);

	return {
		name: item.name,
		price: item.price,
		unitPrice: pricePerLiter,
		id: item.id,
		imageUrl: buildImageUrl(item.id),
		brand: null,
		category: item.productGroupName?.[0] ?? null,
		abv: item.abv ?? null,
		...(offer && { offer }),
	};
}

export async function searchProducts(
	query: string,
	storeId: string | undefined,
	limit: number,
): Promise<SearchResult> {
	logger.info({ query, storeId, limit }, "Alko product search");

	const body: Record<string, unknown> = {
		top: limit,
		skip: 0,
		search: query,
	};
	if (storeId) {
		body.storeId = storeId;
	}

	const response = await alkoFetch(
		`${BASE_URL}/api/search/product?lang=fi`,
		"POST",
		{ "Content-Type": "application/json" },
		JSON.stringify(body),
	);

	if (!response.ok) {
		throw new Error(`Alko search API HTTP ${response.status}`);
	}

	let result: SearchResult;
	try {
		result = parseSearchResponse(await response.json(), query, storeId);
	} catch (err) {
		logger.error({ err }, "Failed to parse Alko search response");
		throw err;
	}

	logger.info({ query, resultCount: result.products.length }, "Alko search completed");
	return result;
}

// Exported so saved responses can be checked offline
export function parseSearchResponse(
	raw: unknown,
	query: string,
	storeId: string | undefined,
): SearchResult {
	const parsed = ProductSearchResponseSchema.parse(raw);
	const products = parsed.value.map(mapProduct);
	return {
		products,
		totalCount: parsed["@odata.count"] ?? products.length,
		query,
		storeId: storeId ?? null,
		chain: "alko",
	};
}

export function parseStoresResponse(raw: unknown): Store[] {
	return StoresResponseSchema.parse(raw).data.map((s) => ({
		id: s.id,
		name: s.name,
		chain: "alko" as const,
		location: s.city,
	}));
}

const AlkoStoreSchema = z.object({
	id: z.string(),
	name: z.string(),
	city: z.string(),
	address: z.string(),
	postalCode: z.string(),
});

const StoresResponseSchema = z.object({
	data: z.array(AlkoStoreSchema),
});

let storeCache: Store[] | null = null;

export async function getStores(city?: string): Promise<Store[]> {
	if (!storeCache) {
		logger.info("Fetching Alko stores");

		const response = await alkoFetch(`${BASE_URL}/api/stores`, "GET");
		if (!response.ok) {
			throw new Error(`Alko stores API HTTP ${response.status}`);
		}

		storeCache = parseStoresResponse(await response.json());

		logger.info({ storeCount: storeCache.length }, "Alko stores fetched");
	}

	if (city) {
		const lower = city.toLowerCase();
		return storeCache.filter((s) => s.location.toLowerCase().includes(lower));
	}

	return storeCache;
}
