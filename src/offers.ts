import { isAvoidedBrand } from "./brands.ts";
import { fetchOffers as fetchKRuokaOffers } from "./browser/k-ruoka.ts";
import { fetchOffers as fetchLidlOffers, isoDay } from "./browser/lidl.ts";
import { type CategoryOffer, fetchStoreOffers } from "./browser/s-kaupat-offers.ts";
import { logger } from "./logger.ts";
import type { ShopOffer } from "./types.ts";

// The Offers tab. Reading a shop's offers takes many requests, so each shop is read once a day, on
// the first visit, and the page asks again while that runs.

// The user never buys these, on offer or not (the same rule the app's Claude messages carry)
const AVOIDED_BRANDS = ["Xtra"];
// A failed read is not repeated by every poll or reopened tab
const RETRY_MS = 5 * 60_000;

export interface ShopOffers {
	shop: string;
	name: string;
	status: "ready" | "loading" | "error";
	offers: ShopOffer[];
	readAt?: string;
	error?: string;
}

interface Source {
	shop: string;
	name: string;
	fetch: () => Promise<ShopOffer[]>;
}

interface State {
	day?: string;
	readAt?: string;
	offers: ShopOffer[];
	running: boolean;
	error?: string;
	failedAt?: number;
}

const states = new Map<string, State>();

export function fromStoreOffer({ product, category }: CategoryOffer): ShopOffer {
	const { price, offer } = product;
	const multiBuy = offer?.multiBuy;
	const regular = offer?.regularPrice ?? (multiBuy ? price : null);
	const now = multiBuy ? multiBuy.price / multiBuy.quantity : price;
	const saving = regular && now != null ? Math.round((1 - now / regular) * 100) : 0;
	return {
		id: product.id,
		name: product.name,
		category,
		price,
		perKg: product.soldByWeight === true,
		...(offer?.regularPrice != null && { regularPrice: offer.regularPrice }),
		...(saving > 0 && { savingPercent: saving }),
		...(multiBuy && { multiBuy }),
		...(product.unitPrice && !product.soldByWeight && { details: product.unitPrice }),
		...(offer?.validUntil && { validUntil: offer.validUntil.slice(0, 10) }),
		url: product.url ?? null,
	};
}

function sources(): Source[] {
	const storeId = process.env.RUOKA_DEFAULT_STORE_ID;
	const kRuokaId = process.env.RUOKA_K_RUOKA_STORE_ID;
	return [
		...(storeId
			? [
					{
						shop: `s-kaupat:${storeId}`,
						name: process.env.RUOKA_DEFAULT_STORE_NAME || "S-Kaupat",
						fetch: async () =>
							(await fetchStoreOffers(storeId))
								.filter(({ product }) => !isAvoidedBrand(product, AVOIDED_BRANDS))
								.map(fromStoreOffer),
					},
				]
			: []),
		{ shop: "lidl", name: "Lidl", fetch: fetchLidlOffers },
		...(kRuokaId
			? [
					{
						shop: `k-ruoka:${kRuokaId}`,
						name: process.env.RUOKA_K_RUOKA_STORE_NAME || "K-Ruoka",
						fetch: () => fetchKRuokaOffers(kRuokaId),
					},
				]
			: []),
	];
}

function refresh(source: Source, state: State, now: Date): void {
	state.running = true;
	source
		.fetch()
		.then((offers) => {
			state.offers = offers;
			state.day = isoDay(now);
			state.readAt = now.toISOString();
			state.error = undefined;
		})
		.catch((err) => {
			logger.warn({ err, shop: source.shop }, "Could not read offers");
			state.error = err instanceof Error ? err.message : String(err);
			state.failedAt = Date.now();
		})
		.finally(() => {
			state.running = false;
		});
}

export function currentOffers(now = new Date(), from = sources()): ShopOffers[] {
	const today = isoDay(now);
	return from.map((source) => {
		const state = states.get(source.shop) ?? { offers: [], running: false };
		states.set(source.shop, state);
		const resting = state.failedAt !== undefined && Date.now() - state.failedAt < RETRY_MS;
		if (state.day !== today && !state.running && !resting) refresh(source, state, now);
		return {
			shop: source.shop,
			name: source.name,
			status: state.running ? "loading" : state.error ? "error" : "ready",
			// Yesterday's list stays useful while today's is read, minus what has ended
			offers: state.offers.filter((o) => !o.validUntil || o.validUntil >= today),
			...(state.readAt && { readAt: state.readAt }),
			...(state.error && { error: state.error }),
		};
	});
}

export function resetOffersForTests(): void {
	states.clear();
}
