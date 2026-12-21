import type { Product } from "./types.ts";

export function isAvoidedBrand(
	product: Pick<Product, "name" | "brand">,
	brands: readonly string[],
): boolean {
	const name = product.name.trim().toLowerCase();
	const brand = product.brand?.trim().toLowerCase();
	return brands.some((b) => {
		const avoided = b.trim().toLowerCase();
		// The brand field is sometimes empty, while the name then still starts with the brand
		return avoided !== "" && (brand === avoided || `${name} `.startsWith(`${avoided} `));
	});
}
