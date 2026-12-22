import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { Product, ProductOffer, SearchResult, Store } from "../types.ts";
import { memoizedLookup } from "./http-retry.ts";
import {
	ALLERGEN_FIELDS,
	AllergenFieldsSchema,
	primeProductAllergens,
} from "./s-kaupat-allergens.ts";
import { isValidId, ORIGIN, requestApi } from "./s-kaupat-api.ts";
import { LOCATION_FIELDS, LocationSchema, primeProductLocation } from "./s-kaupat-location.ts";
import {
	NUTRITION_FIELDS,
	NutritionDetailsSchema,
	primeProductNutrition,
} from "./s-kaupat-nutrition.ts";

const ProductImageSchema = z.object({
	urlTemplate: z.string(),
});

const HierarchyItemSchema = z.object({
	name: z.string(),
});

const PricingSchema = z.object({
	currentPrice: z.number().nullable(),
	comparisonPrice: z.number().nullable(),
	comparisonUnit: z.string().nullable(),
	regularPrice: z.number().nullish(),
	campaignPrice: z.number().nullable(),
	campaignPriceValidUntil: z.string().nullish(),
	lowest30DayPrice: z.number().nullish(),
});

const SKaupatProductSchema = z.object({
	name: z.string(),
	ean: z.string(),
	slug: z.string().nullish(),
	price: z.number().nullable(),
	priceUnit: z.string().nullish(),
	measurement: z.object({ pceApproxWeight: z.number().nullish() }).nullish(),
	store: z
		.object({
			labels: z
				.array(z.object({ labelText: z.string().nullish(), labelType: z.string().nullish() }))
				.nullish(),
		})
		.nullish(),
	brandName: z.string().nullable(),
	pricing: PricingSchema,
	productDetails: z.object({
		productImages: z.object({
			mainImage: ProductImageSchema.nullable(),
		}),
	}),
	hierarchyPath: z.array(HierarchyItemSchema),
});

export const ProductListItemSchema = z.object({
	product: SKaupatProductSchema,
});

const SearchResponseSchema = z.object({
	data: z.object({
		store: z.object({
			products: z.object({
				total: z.number(),
				productListItems: z.array(ProductListItemSchema),
			}),
		}),
	}),
});

function buildImageUrl(urlTemplate: string): string {
	return urlTemplate.replace("{MODIFIERS}", "w_200,h_200").replace("{EXTENSION}", "png");
}

const MULTI_BUY_RE = /^(\d+)\s*kpl\s*=\s*(\d+(?:[.,]\d+)?)\s*€$/i;

function readOffer(p: z.infer<typeof SKaupatProductSchema>): ProductOffer | null {
	const label = p.store?.labels
		?.find((l) => l.labelType === "CAMPAIGN")
		?.labelText?.replace(/\s+/g, " ")
		.trim();
	const { currentPrice, regularPrice, campaignPriceValidUntil, lowest30DayPrice } = p.pricing;
	const reduced = currentPrice != null && regularPrice != null && currentPrice < regularPrice;
	if (!label && !reduced) return null;

	const multiBuy = label ? MULTI_BUY_RE.exec(label) : null;
	return {
		label: label || "Kampanja",
		...(reduced && { regularPrice }),
		...(campaignPriceValidUntil && { validUntil: campaignPriceValidUntil }),
		...(lowest30DayPrice != null && { lowest30DayPrice }),
		...(multiBuy?.[1] &&
			multiBuy[2] && {
				multiBuy: {
					quantity: Number(multiBuy[1]),
					price: Number(multiBuy[2].replace(",", ".")),
				},
			}),
	};
}

const NON_FOOD =
	/lemmik|koira|kissa|kosmeti|kauneus|hygieni|hius|ihonhoito|saippua|hammas|suunhoito|terveys|kodin|puhdist|pesuaine|lelu|vapaa-aika|pukeutu|vaatteet|astiat|elektroni|sisust|lehdet|kirjat|tupakka/i;

export function mapProduct(item: z.infer<typeof ProductListItemSchema>): Product {
	const p = item.product;
	const { comparisonPrice, comparisonUnit } = p.pricing;
	const offer = readOffer(p);
	// For goods sold by the kilo the "piece" weight is only the scale's step (0.1 kg)
	const soldByWeight = p.priceUnit?.toUpperCase() === "KG";
	const pieceWeight = p.measurement?.pceApproxWeight;

	return {
		name: p.name,
		price: p.pricing.currentPrice ?? p.price,
		unitPrice:
			comparisonPrice != null && comparisonUnit
				? `${comparisonPrice.toFixed(2).replace(".", ",")} \u20AC/${comparisonUnit.toLowerCase()}`
				: null,
		id: p.ean,
		imageUrl: p.productDetails.productImages.mainImage
			? buildImageUrl(p.productDetails.productImages.mainImage.urlTemplate)
			: null,
		brand: p.brandName,
		category: p.hierarchyPath[0]?.name ?? null,
		...(p.hierarchyPath.some(({ name }) => NON_FOOD.test(name)) && { nonFood: true as const }),
		url: p.slug ? `${ORIGIN}/tuote/${p.slug}/${p.ean}` : null,
		...(offer && { offer }),
		...(soldByWeight && { soldByWeight: true as const }),
		...(!soldByWeight && pieceWeight && pieceWeight > 0 && { pieceWeightKg: pieceWeight }),
	};
}

export const PRODUCT_FIELDS =
	"ean name slug price priceUnit brandName measurement { pceApproxWeight } " +
	"pricing { currentPrice regularPrice campaignPrice campaignPriceValidUntil lowest30DayPrice comparisonPrice comparisonUnit } " +
	"store(storeId: $storeId) { labels { labelText labelType } } " +
	"hierarchyPath { name } productDetails { productImages { mainImage { urlTemplate } } }";

const searchQuery = (extraFields: string) =>
	`query($queryString: String!, $storeId: ID!, $limit: Int!) { store(id: $storeId) { products(queryString: $queryString, from: 0, limit: $limit) { total productListItems { product { ${PRODUCT_FIELDS} ${extraFields} } } } } }`;

const DETAIL_FIELDS = `storeId ${LOCATION_FIELDS} ${ALLERGEN_FIELDS} ${NUTRITION_FIELDS}`;

async function fetchProducts(query: string, storeId: string, limit: number): Promise<unknown> {
	const variables = { queryString: query, storeId, limit };
	let response = await requestApi(searchQuery(DETAIL_FIELDS), variables);
	if (response.status === 400) {
		// A renamed detail field makes the API refuse the whole query. Prices still work without the
		// details, which are then looked up (and reported as unknown) one by one.
		logger.warn({ body: await response.text() }, "S-Kaupat refused the detailed search");
		response = await requestApi(searchQuery(""), variables);
	}
	if (!response.ok) throw new Error(`S-Kaupat API HTTP ${response.status}`);
	return response.json();
}

const DetailedSearchSchema = z.object({
	data: z.object({
		store: z.object({
			products: z.object({
				productListItems: z.array(
					z.object({
						product: AllergenFieldsSchema.required().extend({
							ean: z.string(),
							storeId: z.string(),
							location: LocationSchema.unwrap().unwrap().nullable(),
							productDetails: NutritionDetailsSchema,
						}),
					}),
				),
			}),
		}),
	}),
});

// Aisles, allergens and nutrition come with the search answer. Handing them to the per-product
// lookups saves up to three requests per product, which is what the CDN's rate limit punished.
export function keepProductDetails(raw: unknown, storeId: string): void {
	const parsed = DetailedSearchSchema.safeParse(raw);
	if (!parsed.success) {
		logger.warn({ issues: parsed.error.issues.slice(0, 3) }, "Search answer without details");
		return;
	}
	for (const { product } of parsed.data.data.store.products.productListItems) {
		if (product.storeId !== storeId || !isValidId(product.ean)) continue;
		primeProductLocation(product.ean, storeId, product.location);
		primeProductAllergens(product.ean, storeId, product);
		primeProductNutrition(product.ean, storeId, product.productDetails);
	}
}

async function searchProductsUncached(
	query: string,
	storeId: string,
	limit: number,
): Promise<SearchResult> {
	logger.info({ query, storeId, limit }, "S-Kaupat product search");
	const raw = await fetchProducts(query, storeId, limit);

	let result: SearchResult;
	try {
		result = parseSearchResponse(raw, query, storeId);
	} catch (err) {
		logger.error({ err, raw }, "Failed to parse S-Kaupat search response");
		throw err;
	}
	keepProductDetails(raw, storeId);

	logger.info(
		{ query, storeId, resultCount: result.products.length, total: result.totalCount },
		"S-Kaupat search completed",
	);
	return result;
}

// Separate from the request so saved responses can be checked offline (and by the weekly live check)
export function parseSearchResponse(raw: unknown, query: string, storeId: string): SearchResult {
	const { total, productListItems } = SearchResponseSchema.parse(raw).data.store.products;
	return {
		products: productListItems.map(mapProduct),
		totalCount: total,
		query,
		storeId,
		chain: "s-kaupat",
	};
}

// A week's plan searches the same staples again and again; prices and listings move slowly
// enough that an hour-old answer is fine, and it keeps the request count (and CDN blocks) down
const searchCache = memoizedLookup<SearchResult>(60 * 60_000, (r) => r.products.length > 0);

export function searchProducts(
	query: string,
	storeId: string,
	limit: number,
): Promise<SearchResult> {
	return searchCache(`${storeId}|${query.trim().toLowerCase()}|${limit}`, () =>
		searchProductsUncached(query, storeId, limit),
	);
}

const StoreSearchStoreSchema = z.object({
	id: z.string(),
	name: z.string(),
	location: z.object({
		address: z.object({
			postcodeName: z.object({
				default: z.string(),
			}),
		}),
	}),
});

const StoreSearchResponseSchema = z.object({
	data: z.object({
		searchStores: z.object({
			totalCount: z.number(),
			cursor: z.string().nullable(),
			stores: z.array(StoreSearchStoreSchema),
		}),
	}),
});

let allStoresCache: Store[] | null = null;

const STORE_QUERY =
	"query($query: String, $cursor: String) { searchStores(query: $query, cursor: $cursor) { totalCount cursor stores { id name location { address { postcodeName { default } } } } } }";

async function fetchStoreSearchPage(query: string | null, cursor: string | null): Promise<unknown> {
	const response = await requestApi(STORE_QUERY, { query, cursor });
	if (!response.ok) throw new Error(`S-Kaupat store search API HTTP ${response.status}`);
	return response.json();
}

export function parseStorePage(raw: unknown): { stores: Store[]; cursor: string | null } {
	const result = StoreSearchResponseSchema.parse(raw).data.searchStores;
	return {
		stores: result.stores.map((s) => ({
			id: s.id,
			name: s.name,
			chain: "s-kaupat",
			location: s.location.address.postcodeName.default,
		})),
		cursor: result.cursor,
	};
}

const MAX_STORE_PAGES = 50;

async function fetchAllStores(query: string | null): Promise<Store[]> {
	const stores: Store[] = [];
	let cursor: string | null = null;
	let pages = 0;

	do {
		const page = parseStorePage(await fetchStoreSearchPage(query, cursor));
		stores.push(...page.stores);
		cursor = page.cursor;
		pages++;
	} while (cursor && pages < MAX_STORE_PAGES);

	return stores;
}

export async function getStores(city?: string): Promise<Store[]> {
	if (city) {
		logger.info({ city }, "Fetching S-Kaupat stores");
		const stores = await fetchAllStores(city);
		logger.info({ city, storeCount: stores.length }, "S-Kaupat stores fetched");
		return stores;
	}

	if (!allStoresCache) {
		logger.info("Fetching all S-Kaupat stores");
		allStoresCache = await fetchAllStores(null);
		logger.info({ storeCount: allStoresCache.length }, "S-Kaupat stores fetched");
	}

	return allStoresCache;
}
