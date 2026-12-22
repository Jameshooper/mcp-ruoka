import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { Product, ProductOffer, SearchResult, ShopOffer, Store } from "../types.ts";
import { isoDay } from "./lidl.ts";
import { getBuildNumber, getPage, resetSession } from "./session.ts";

const API_TIMEOUT = 30_000;

const BlockedResponseSchema = z.object({
	_blocked: z.literal(true),
	_status: z.number(),
	_body: z.string(),
});

const UnitPriceSchema = z.object({ value: z.number(), unit: z.string() });

// `discount` lowers the price of one, `batch` is the price of `amount` together. Both can need the
// Plussa card, which the user has, so they count in full.
const DiscountSchema = z.object({
	price: z.number().positive(),
	unitPrice: UnitPriceSchema.optional().catch(undefined),
	discountType: z.string().optional().catch(undefined),
	startDate: z.string().optional().catch(undefined),
	endDate: z.string().optional().catch(undefined),
	discountAvailability: z.object({ store: z.boolean() }).optional().catch(undefined),
});
type Discount = z.infer<typeof DiscountSchema>;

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
								unitPrice: UnitPriceSchema.optional(),
							})
							.optional(),
						// An offer in a new shape must not cost the product its normal price
						discount: DiscountSchema.optional().catch(undefined),
						batch: DiscountSchema.extend({ amount: z.number().int().min(2) })
							.optional()
							.catch(undefined),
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

function running(discount: Discount | undefined, today: string): Discount | undefined {
	if (!discount || discount.discountAvailability?.store === false) return undefined;
	if (discount.startDate && isoDay(new Date(discount.startDate)) > today) return undefined;
	if (discount.endDate && isoDay(new Date(discount.endDate)) < today) return undefined;
	return discount;
}

const isPlussa = (discount: Discount) => discount.discountType === "PLUSSA";

function parseProduct(item: z.infer<typeof ApiProductSchema>): Product {
	const p = item.product;
	const pricing = p.mobilescan?.pricing;
	const normal = pricing?.normal;
	const today = isoDay(new Date());

	const reduced = running(pricing?.discount, today);
	const cut = reduced && (!normal || reduced.price < normal.price) ? reduced : undefined;
	const price = cut?.price ?? normal?.price ?? null;
	const batch = running(pricing?.batch, today);
	const quantity = batch && pricing?.batch ? pricing.batch.amount : 0;
	const deal = batch && (price === null || batch.price < quantity * price) ? batch : undefined;

	let unitPrice = cut?.unitPrice ?? normal?.unitPrice;
	if (cut && !cut.unitPrice && normal?.unitPrice) {
		unitPrice = {
			...normal.unitPrice,
			value: (normal.unitPrice.value * cut.price) / normal.price,
		};
	}

	const source = deal ?? cut;
	const offer: ProductOffer | undefined = source && {
		label: `${isPlussa(source) ? "Plussa-etu" : "Tarjous"}${
			deal ? ` ${quantity} kpl = ${deal.price.toFixed(2).replace(".", ",")} €` : ""
		}`,
		...(cut && normal && { regularPrice: normal.price }),
		...(deal && { multiBuy: { quantity, price: deal.price } }),
		...(source.endDate && { validUntil: isoDay(new Date(source.endDate)) }),
		...([cut, deal].some((d) => d && isPlussa(d)) && { needsCard: "Plussa" }),
	};

	return {
		name: p.localizedName.finnish,
		price,
		unitPrice: unitPrice
			? `${unitPrice.value.toFixed(2).replace(".", ",")} €/${unitPrice.unit}`
			: null,
		id: p.ean,
		imageUrl: p.images?.[0] ?? null,
		brand: p.brand?.name ?? null,
		category: p.category?.localizedName?.finnish ?? null,
		...(offer && { offer }),
	};
}

async function fetchSearchApi(
	query: string,
	storeId: string,
	limit: number,
	onlyDiscounted = false,
): Promise<SearchEvalResult> {
	const page = await getPage();
	const buildNumber = getBuildNumber();

	const raw = await page.evaluate(
		async ({
			query,
			storeId,
			limit,
			onlyDiscounted,
			buildNumber,
			timeout,
		}: {
			query: string;
			storeId: string;
			limit: number;
			onlyDiscounted: boolean;
			buildNumber: string;
			timeout: number;
		}) => {
			const params = new URLSearchParams({
				offset: "0",
				language: "fi",
				storeId,
				limit: String(limit),
				discountFilter: String(onlyDiscounted),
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
		{ query, storeId, limit, onlyDiscounted, buildNumber, timeout: API_TIMEOUT },
	);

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
	onlyDiscounted = false,
): Promise<SearchResult> {
	logger.info({ query, storeId, limit }, "K-Ruoka product search");

	let data = await fetchSearchApi(query, storeId, limit, onlyDiscounted);

	if (isBlocked(data)) {
		logger.warn({ status: data._status }, "Cloudflare block on product search, resetting session");
		await resetSession();
		data = await fetchSearchApi(query, storeId, limit, onlyDiscounted);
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

// K-Ruoka has no known way to list a store's offers, so everyday foods are searched one by one and
// what is on offer is kept
const OFFER_SEARCHES = [
	"lohi",
	"kala",
	"katkarapu",
	"broileri",
	"kana",
	"kalkkuna",
	"jauheliha",
	"nauta",
	"possu",
	"makkara",
	"kinkku",
	"pekoni",
	"juusto",
	"maito",
	"kerma",
	"jogurtti",
	"voi",
	"kananmuna",
	"peruna",
	"porkkana",
	"sipuli",
	"tomaatti",
	"kurkku",
	"paprika",
	"salaatti",
	"kaali",
	"sieni",
	"omena",
	"banaani",
	"marja",
	"leipä",
	"tortilla",
	"pasta",
	"riisi",
	"papu",
	"kastike",
	"öljy",
	"kahvi",
	"mehu",
	"pizza",
];
const OFFER_SEARCH_LIMIT = 100;
const OFFER_SEARCH_PAUSE_MS = 250;

// The search matches loosely ("lohi" finds suitcases), so only the site's own food categories count.
// "Lapset" has baby food but mostly toys, and stays out.
const FOOD_CATEGORIES = new Map([
	["Hedelmät ja vihannekset", "Fruit and vegetables"],
	["Liha ja kasviproteiinit", "Meat"],
	["Kala ja merenelävät", "Fish"],
	["Maito, juusto, munat ja rasvat", "Dairy and eggs"],
	["Leivät, keksit ja leivonnaiset", "Bread"],
	["Valmisruoka", "Ready meals"],
	["Pakasteet", "Frozen"],
	["Kuivat elintarvikkeet ja leivonta", "Dry goods"],
	["Texmex ja maailman maut", "Dry goods"],
	["Säilykkeet, keitot ja ateria-ainekset", "Dry goods"],
	["Mausteet ja maustaminen", "Sauces and spices"],
	["Öljyt, etikat ja salaattikastikkeet", "Sauces and spices"],
	["Juomat", "Drinks"],
	["Makeiset ja naposteltavat", "Sweets and snacks"],
]);

export function toShopOffer(product: Product): ShopOffer | null {
	const { offer, price, unitPrice } = product;
	const category = FOOD_CATEGORIES.get(product.category ?? "");
	// The user only wants the Plussa offers listed; ordinary price cuts still count in prices
	if (!offer?.needsCard || !category) return null;
	const { multiBuy } = offer;
	const regular = offer.regularPrice ?? (multiBuy ? price : null);
	const now = multiBuy ? multiBuy.price / multiBuy.quantity : price;
	const saving = regular && now !== null ? Math.round((1 - now / regular) * 100) : 0;
	const perKg = price !== null && unitPrice === `${price.toFixed(2).replace(".", ",")} €/kg`;
	return {
		id: product.id,
		name: product.name,
		category,
		price,
		perKg,
		...(regular && { regularPrice: regular }),
		...(saving > 0 && { savingPercent: saving }),
		...(multiBuy && { multiBuy }),
		...(unitPrice && !perKg && { details: unitPrice }),
		needsCard: offer.needsCard,
		...(offer.validUntil && { validUntil: offer.validUntil }),
		url: null,
	};
}

export async function fetchOffers(
	storeId: string,
	search: typeof searchProducts = searchProducts,
	pauseMs = OFFER_SEARCH_PAUSE_MS,
): Promise<ShopOffer[]> {
	const offers = new Map<string, ShopOffer>();
	let read = 0;
	const skipped = new Set<string>();
	for (const query of OFFER_SEARCHES) {
		const { products } = await search(query, storeId, OFFER_SEARCH_LIMIT, true);
		read += products.length;
		for (const product of products) {
			const offer = toShopOffer(product);
			if (offer) offers.set(offer.id, offer);
			else if (product.offer?.needsCard) skipped.add(product.category ?? "none");
		}
		// One browser page serves everything, so leave room for the user's own searches
		await Bun.sleep(pauseMs);
	}
	logger.info(
		{ storeId, read, offers: offers.size, skippedCategories: [...skipped] },
		"K-Ruoka offers read",
	);
	return [...offers.values()];
}
