export type Chain = "k-ruoka" | "s-kaupat" | "alko";

export interface ProductLocation {
	aisle: string | null;
	floor: number | null;
}

export interface AllergenFlag {
	term: string;
	source: "declared allergens" | "ingredients";
	text: string;
	level: string | null;
	// "may_contain": a precautionary trace statement, not an ingredient
	kind: "contains" | "may_contain";
}

export interface AllergenCheck {
	status: "flagged" | "no_match" | "unknown" | "pending";
	flags: AllergenFlag[];
	note?: string;
}

export type LocationStatus = "found" | "none" | "unknown" | "pending";

export interface ProductOffer {
	// The store's own wording, e.g. "Kampanja" or "2 kpl = 3 €"
	label: string;
	// Set when the price itself is reduced; `price` is then already the offer price
	regularPrice?: number;
	validUntil?: string;
	lowest30DayPrice?: number;
	// "2 for 3 €": this many packs together cost `price`
	multiBuy?: { quantity: number; price: number };
	// The loyalty card the offer needs
	needsCard?: string;
}

// One line on the Offers tab, the same shape for every shop
export interface ShopOffer {
	id: string;
	name: string;
	category: string;
	// What one costs (or 1 kg); null when only a bundle has a price
	price: number | null;
	perKg: boolean;
	// Lidl's non-food offers, shown apart from food
	middleAisle?: true;
	regularPrice?: number;
	savingPercent?: number;
	multiBuy?: { quantity: number; price: number };
	details?: string;
	// The loyalty app the price needs
	needsApp?: string;
	needsCard?: string;
	validFrom?: string;
	validUntil?: string;
	url: string | null;
}

export interface Product {
	name: string;
	price: number | null;
	unitPrice: string | null;
	id: string;
	imageUrl: string | null;
	brand: string | null;
	category: string | null;
	// Pet food, soap and the like, which a search for an ingredient also finds
	nonFood?: true;
	abv?: number | null;
	url?: string | null;
	offer?: ProductOffer;
	// Counter goods (fish, meat): `price` is for 1 kg and you buy the exact amount you need
	soldByWeight?: true;
	// Average weight of one piece of loose produce, which makes a need in pieces priceable
	pieceWeightKg?: number;
	location?: ProductLocation | null;
	locationStatus?: LocationStatus;
	allergenCheck?: AllergenCheck;
}

export interface Store {
	id: string;
	name: string;
	chain: Chain;
	location: string;
}

export interface SearchResult {
	products: Product[];
	totalCount: number;
	query: string;
	storeId: string | null;
	chain: Chain;
}
