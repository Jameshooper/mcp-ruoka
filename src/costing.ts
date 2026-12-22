import type { Product } from "./types.ts";

export type QuantityUnit = "g" | "kg" | "ml" | "l" | "pcs";

export interface Quantity {
	amount: number;
	unit: QuantityUnit;
}

export type Dimension = "mass" | "volume" | "count";

interface Base {
	dimension: Dimension;
	// kg for mass, litres for volume, pieces for count
	value: number;
}

export type CostResult =
	| { status: "ok"; packSize: string; packages: number; basketCost: number; usedCost: number }
	| { status: "unit_mismatch" | "no_price" };

// A pack counts as covering the need if it falls short by under 2%: unit prices are rounded
// to cents, so a 400 g can would otherwise look like 400.3 g and demand a second pack
const PACK_TOLERANCE = 0.02;

const UNIT_PRICE_RE = /^\s*(\d[\d\s]*(?:[.,]\d+)?)\s*€\s*\/\s*(\S+)\s*$/;

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

export function parseUnitPrice(
	text: string | null | undefined,
): { perBase: number; dimension: Dimension } | null {
	const match = text ? UNIT_PRICE_RE.exec(text) : null;
	if (!match?.[1] || !match[2]) return null;

	const value = Number(match[1].replace(/\s/g, "").replace(",", "."));
	if (!Number.isFinite(value) || value <= 0) return null;

	switch (match[2].toLowerCase()) {
		case "kg":
			return { perBase: value, dimension: "mass" };
		case "g":
			return { perBase: value * 1000, dimension: "mass" };
		case "l":
		case "ltr":
			return { perBase: value, dimension: "volume" };
		case "ml":
			return { perBase: value * 1000, dimension: "volume" };
		case "kpl":
		case "kappale":
		case "pce":
		case "pcs":
			return { perBase: value, dimension: "count" };
		default:
			return null;
	}
}

export function toBase(quantity: Quantity): Base {
	switch (quantity.unit) {
		case "g":
			return { dimension: "mass", value: quantity.amount / 1000 };
		case "kg":
			return { dimension: "mass", value: quantity.amount };
		case "ml":
			return { dimension: "volume", value: quantity.amount / 1000 };
		case "l":
			return { dimension: "volume", value: quantity.amount };
		case "pcs":
			return { dimension: "count", value: quantity.amount };
	}
}

export function describePack(dimension: Dimension, size: number): string {
	switch (dimension) {
		case "mass":
			return size < 1 ? `${Math.round(size * 1000)} g` : `${round2(size)} kg`;
		case "volume":
			return size < 1 ? `${Math.round(size * 1000)} ml` : `${round2(size)} l`;
		case "count":
			return `${Math.round(size * 100) / 100} pcs`;
	}
}

export type PricedProduct = Pick<
	Product,
	"price" | "unitPrice" | "offer" | "soldByWeight" | "pieceWeightKg"
> & { name?: string };

// "8-pack", "12 kpl" and the "M10" of an egg box
const PIECES_RE = /\b(\d{1,2})\s*-?\s*(?:kpl|pack|pk)\b|\bM(\d{1,2})\b/i;
const STOCK_CUBE_RE = /liemi(?:kuutio|jauhe)/i;
const HERB_RE =
	/basilika|tilli|persilja|ruohosipuli|korianteri|minttu|timjami|rosmariini|rakuuna|salvia/i;
// Rough kitchen figures: they price an amount, they do not weigh it
const STOCK_CUBE_KG_PER_LITRE = 0.02;
const HERB_POT_KG = 0.02;
const CITRUS_JUICE_LITRES_PER_KG = 0.4;

// How much of the wanted unit is in a pack sold by another one, or null when nobody could say
function convertedSize(
	product: PricedProduct,
	own: { size: number; dimension: Dimension },
	wanted: Dimension,
): number | null {
	const name = product.name ?? "";
	if (wanted === "count") {
		const pieces = PIECES_RE.exec(name);
		return Number(pieces?.[1] ?? pieces?.[2]) || null;
	}
	if (own.dimension === "count") {
		return wanted === "mass" && HERB_RE.test(name) ? own.size * HERB_POT_KG : null;
	}
	if (wanted === "volume" && STOCK_CUBE_RE.test(name)) return own.size / STOCK_CUBE_KG_PER_LITRE;
	if (wanted === "volume" && product.pieceWeightKg) {
		return /sitruuna|lime/i.test(name) ? own.size * CITRUS_JUICE_LITRES_PER_KG : null;
	}
	// Sauces, cream and the like weigh about a kilo a litre
	return own.size;
}

// One pack in the unit the need is given in (kg, l or pieces), or null when they cannot be compared.
// Pack size comes from price / unit price because product names carry it in inconsistent
// formats ("380/230 g", "4x28g", "0,5 l"). For canned goods the unit price is per drained
// weight, which is the usable amount anyway.
export function packSizeBase(
	product: PricedProduct,
	dimension: Dimension,
): { size: number; perBase: number } | null {
	const unitPrice = parseUnitPrice(product.unitPrice);
	if (product.price == null || product.price <= 0 || !unitPrice) return null;
	if (unitPrice.dimension === dimension) {
		return { size: product.price / unitPrice.perBase, perBase: unitPrice.perBase };
	}
	// Loose produce is priced per piece at its average weight, so a need in pieces is a count of them
	if (dimension === "count" && product.pieceWeightKg) return { size: 1, perBase: product.price };
	const own = {
		size: product.price / unitPrice.perBase,
		dimension: unitPrice.dimension,
	};
	const size = convertedSize(product, own, dimension);
	return size ? { size, perBase: product.price / size } : null;
}

function priceOfPacks(product: PricedProduct, price: number, packages: number): number {
	const deal = product.offer?.multiBuy;
	if (!deal || deal.quantity < 2 || deal.price >= deal.quantity * price) return packages * price;
	return Math.floor(packages / deal.quantity) * deal.price + (packages % deal.quantity) * price;
}

export function costProduct(product: PricedProduct, quantity: Quantity): CostResult {
	const need = toBase(quantity);
	const pack = packSizeBase(product, need.dimension);
	if (product.price == null || product.price <= 0 || !parseUnitPrice(product.unitPrice))
		return { status: "no_price" };
	if (!pack) return { status: "unit_mismatch" };

	if (product.soldByWeight) {
		const cost = round2(need.value * pack.perBase);
		return {
			status: "ok",
			packSize: describePack(need.dimension, need.value),
			packages: 1,
			basketCost: cost,
			usedCost: cost,
		};
	}

	const packages = Math.max(1, Math.ceil(need.value / pack.size - PACK_TOLERANCE));
	const basketCost = priceOfPacks(product, product.price, packages);
	// A bundle deal lowers what every gram in it costs
	const dealFactor = basketCost / (packages * product.price);
	return {
		status: "ok",
		packSize: describePack(need.dimension, pack.size),
		packages,
		basketCost: round2(basketCost),
		usedCost: round2(need.value * pack.perBase * dealFactor),
	};
}

// What the offer takes off this purchase compared to the normal price
export function offerSaving(
	product: PricedProduct,
	cost: { packages: number; basketCost: number },
): number {
	if (!product.offer || !product.price) return 0;
	const regular = product.offer.regularPrice ?? product.price;
	const packs = product.soldByWeight ? cost.basketCost / product.price : cost.packages;
	return Math.max(round2(packs * regular - cost.basketCost), 0);
}

export interface CostTotals {
	basketTotal: number;
	usedTotal: number;
	basketPerPerson?: number;
	usedPerPerson?: number;
}

export function sumCosts(
	picks: Array<Extract<CostResult, { status: "ok" }>>,
	servings: number | undefined,
): CostTotals {
	const basketTotal = round2(picks.reduce((sum, c) => sum + c.basketCost, 0));
	const usedTotal = round2(picks.reduce((sum, c) => sum + c.usedCost, 0));
	return {
		basketTotal,
		usedTotal,
		...(servings && {
			basketPerPerson: round2(basketTotal / servings),
			usedPerPerson: round2(usedTotal / servings),
		}),
	};
}
