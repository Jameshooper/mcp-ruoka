import { isAvoidedBrand } from "./brands.ts";
import { getProductAllergens, matchAvoidTerms } from "./browser/s-kaupat-allergens.ts";
import { AVOIDED_ALLERGENS, AVOIDED_BRANDS } from "./household.ts";
import { runSearch } from "./tools/search.ts";

export interface Swap {
	id: string;
	name: string;
	price: number | null;
	unitPrice: string | null;
	imageUrl: string | null;
	// The avoided allergens its label names; null when the store shows no label
	allergens: string[] | null;
}

// Products at the main shop to buy instead of the one the app chose
export async function findSwaps(query: string): Promise<Swap[]> {
	const storeId = process.env.RUOKA_DEFAULT_STORE_ID;
	if (!storeId) return [];
	const { products } = await runSearch("s-kaupat", query, storeId, 20);
	const allowed = products
		.filter((p) => !p.nonFood && !isAvoidedBrand(p, AVOIDED_BRANDS))
		.slice(0, 12);
	return Promise.all(
		allowed.map(async (p) => {
			const check = await getProductAllergens(p.id, storeId).then(
				(details) => matchAvoidTerms(details, AVOIDED_ALLERGENS),
				() => null,
			);
			return {
				id: p.id,
				name: p.name,
				price: p.price,
				unitPrice: p.unitPrice,
				imageUrl: p.imageUrl,
				allergens:
					!check || check.status === "unknown"
						? null
						: [...new Set(check.flags.map((f) => f.term))],
			};
		}),
	);
}
