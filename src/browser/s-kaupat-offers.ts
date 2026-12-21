import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { Product } from "../types.ts";
import { mapProduct, PRODUCT_FIELDS, ProductListItemSchema } from "./s-kaupat.ts";
import { isValidId, requestApi } from "./s-kaupat-api.ts";

// The API ignores every campaign filter and its own "Kampanjat" category lists almost nothing, so
// the only way to a store's offers is to read the food categories and keep what is reduced.
const CATEGORIES: ReadonlyArray<readonly [slug: string, label: string]> = [
	["ruokatori", "Fresh counter"],
	["hedelmat-ja-vihannekset", "Fruit and vegetables"],
	["liha-ja-kasviproteiinit", "Meat"],
	["kala-ja-merenelavat", "Fish"],
	["maito-munat-ja-rasvat", "Dairy and eggs"],
	["juustot-tofut-ja-kasvipohjaiset", "Dairy and eggs"],
	["leivat-ja-leivonnaiset", "Bread"],
	["valmisruoka", "Ready meals"],
	["pakasteet", "Frozen"],
	["pastat-riisit-ja-nuudelit", "Dry goods"],
	["kuivatuotteet-ja-leivonta", "Dry goods"],
	["texmex-ja-maailman-makuja", "Dry goods"],
	["hillot-ja-sailykkeet", "Dry goods"],
	["oljyt-maustaminen-ja-kastikkeet", "Sauces and spices"],
	["alkoholi-ja-virvoitusjuomat", "Drinks"],
	["kahvit-teet-ja-mehut", "Drinks"],
	["karkit-suklaat-ja-keksit", "Sweets and snacks"],
	["snacksit", "Sweets and snacks"],
];

// The API caps a page at 100 products and refuses a query with too many aliases
const PAGE = 100;
const PAGES_PER_REQUEST = 5;
const MAX_PRODUCTS = 5000;
// Half of what the shared request queue allows, so a price lookup is not stuck behind a sweep
const WORKERS = 2;

const PagesSchema = z.object({
	data: z.object({
		store: z.record(
			z.string(),
			z.object({ total: z.number(), productListItems: z.array(ProductListItemSchema) }),
		),
	}),
});

export interface CategoryOffer {
	product: Product;
	category: string;
}

export function parseCategoryPages(raw: unknown): { total: number; products: Product[] } {
	const pages = Object.values(PagesSchema.parse(raw).data.store);
	return {
		total: Math.max(0, ...pages.map((p) => p.total)),
		products: pages.flatMap((p) => p.productListItems.map(mapProduct)),
	};
}

async function fetchPages(slug: string, storeId: string, offsets: number[]) {
	const pages = offsets.map(
		(from) =>
			`p${from}: products(queryString: "", slug: "${slug}", from: ${from}, limit: ${PAGE}) { total productListItems { product { ${PRODUCT_FIELDS} } } }`,
	);
	const response = await requestApi(
		`query($storeId: ID!) { store(id: $storeId) { ${pages.join(" ")} } }`,
		{ storeId },
	);
	if (!response.ok) throw new Error(`S-Kaupat API HTTP ${response.status}`);
	return parseCategoryPages(await response.json());
}

function offsets(from: number, until: number): number[] {
	const list: number[] = [];
	for (let at = from; at < until && list.length < PAGES_PER_REQUEST; at += PAGE) list.push(at);
	return list;
}

// Any failed request ends the whole sweep: half a list would look like a week with few offers,
// and asking on while the CDN refuses would pause the shop for price lookups too.
export async function fetchStoreOffers(storeId: string): Promise<CategoryOffer[]> {
	if (!isValidId(storeId)) throw new Error("Invalid store ID");
	const found = new Map<string, CategoryOffer>();
	const queue = [...CATEGORIES];
	let read = 0;
	let failed = false;

	const worker = async () => {
		for (let next = queue.shift(); next && !failed; next = queue.shift()) {
			const [slug, category] = next;
			let until = PAGE * PAGES_PER_REQUEST;
			for (let from = 0; from < until && !failed; from += PAGE * PAGES_PER_REQUEST) {
				const { total, products } = await fetchPages(slug, storeId, offsets(from, until));
				if (total === 0) logger.warn({ slug }, "S-Kaupat category is empty; was it renamed?");
				until = Math.min(total, MAX_PRODUCTS);
				read += products.length;
				for (const product of products) {
					if (product.offer && !found.has(product.id)) {
						found.set(product.id, { product, category });
					}
				}
			}
		}
	};
	await Promise.all(
		Array.from({ length: WORKERS }, () =>
			worker().catch((error) => {
				failed = true;
				throw error;
			}),
		),
	);
	if (read === 0) throw new Error("S-Kaupat listed no products for this store");
	logger.info({ storeId, read, offers: found.size }, "S-Kaupat offers read");
	return [...found.values()];
}
