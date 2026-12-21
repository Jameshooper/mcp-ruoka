import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { ShopOffer } from "../types.ts";

// Lidl has no online shop in Finland, only its offers: food and the "middle aisle". They come from two places with
// the same product data: the weekly offer pages, whose tiles carry it as JSON in an attribute, and
// the site's product search. Neither has everything. The magazine itself is only pictures and a
// print PDF, but the products in it are in the search, with the magazine's dates.

const ORIGIN = "https://www.lidl.fi";
const TIMEOUT = 20_000;
const MAX_PAGES = 10;
const SEARCH_PAGE_SIZE = 60;
const MAX_SEARCH_PAGES = 20;
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const FOOD_ROOT = "Ruoka ja muut elintarvikkeet";
const ALCOHOL_ROOT = "Alkoholijuomat";
const CATEGORY_LABELS: Record<string, string> = {
	"Hedelmät ja vihannekset": "Fruit and vegetables",
	Lihat: "Meat",
	"Kala ja äyriäiset": "Fish",
	"Juustot, maitotuotteet ja kananmunat": "Dairy and eggs",
	"Paistopiste, leivät ja leivonnaiset": "Bread",
	Valmisruoat: "Ready meals",
	Pakasteet: "Frozen",
	"Murot, hillot ja hunajat": "Dry goods",
	"Öljyt, mausteet ja kastikkeet": "Sauces and spices",
	Juomat: "Drinks",
	"Makeiset ja snacksit": "Sweets and snacks",
};
// These sit under food in Lidl's categories
const HOUSEHOLD_LABELS: Record<string, string> = {
	Lemmikkitarvikkeet: "Pets",
	Kotitalous: "Household and beauty",
	"Kosmetiikka ja hyvinvointi": "Household and beauty",
	"Kasvit ja kukat": "Plants",
};
const MIDDLE_AISLE_LABELS: Record<string, string> = {
	"Keittiö ja kodinhoito": "Kitchen",
	"Koti ja sisustus": "Home",
	"Muoti ja asusteet": "Clothes",
	"Vauvat, lapset ja lelut": "Kids and toys",
	"Remontointi ja puutarha": "Tools and garden",
	"Urheilu ja vapaa-aika": "Sports and leisure",
	Lemmikit: "Pets",
};

const PriceSchema = z.object({
	price: z.number(),
	oldPrice: z.number().nullish(),
	prefix: z.string().nullish(),
	discount: z.object({ discountText: z.string().nullish() }).nullish(),
	packaging: z.object({ text: z.string().nullish() }).nullish(),
	basePrice: z.object({ text: z.string().nullish() }).nullish(),
});

const TileSchema = z.object({
	productId: z.number(),
	fullTitle: z.string(),
	category: z.string().nullish(),
	canonicalUrl: z.string().nullish(),
	keyfacts: z.object({ wonCategoryPrimary: z.string().nullish() }).nullish(),
	storeStartDate: z.number().nullish(),
	storeEndDate: z.number().nullish(),
	regionsPrices: z
		.record(
			z.string(),
			z.object({
				currentPrice: PriceSchema.optional().catch(undefined),
				currentLidlPlusPrice: z.object({ price: PriceSchema }).optional().catch(undefined),
			}),
		)
		.nullish(),
});

const SearchSchema = z.object({
	numFound: z.number(),
	items: z.array(z.object({ gridbox: z.object({ data: z.unknown() }).nullish() })),
});

const helsinkiDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Helsinki" });
export const isoDay = (date: Date): string => helsinkiDay.format(date);

function shelf(tile: z.infer<typeof TileSchema>): { category: string; middleAisle?: true } {
	const [, root = "", group = ""] = (tile.keyfacts?.wonCategoryPrimary ?? "").split("/");
	if (root === FOOD_ROOT) {
		const household = HOUSEHOLD_LABELS[group];
		if (household) return { category: household, middleAisle: true };
		return { category: CATEGORY_LABELS[group] ?? "Other food" };
	}
	if (root === ALCOHOL_ROOT) return { category: "Drinks" };
	// Lidl files some food oddly (a carrot casserole under rodent cages), but marks it as food
	if (tile.category && tile.category !== "NonFood") return { category: "Other food" };
	return { category: MIDDLE_AISLE_LABELS[root] ?? "Other", middleAisle: true };
}

function readTile(tile: z.infer<typeof TileSchema>): ShopOffer | null {
	const { category, middleAisle } = shelf(tile);
	const region = Object.values(tile.regionsPrices ?? {})[0];
	const plus = region?.currentLidlPlusPrice?.price;
	const price = plus ?? region?.currentPrice;
	// Middle aisle products sold in several versions have their prices only on the product page
	if (!price && !middleAisle) return null;

	const discount = price?.discount?.discountText?.trim();
	// "4 kpl -35%": both prices are then for the whole bundle
	const bundle = Number(/^(\d+)\s*kpl\b/i.exec(discount ?? "")?.[1]) || 1;
	const oldPrice = price?.oldPrice ?? (plus ? region?.currentPrice?.price : undefined);
	const reduced = price && oldPrice != null && oldPrice > price.price;
	const details = [price?.packaging?.text, price?.basePrice?.text]
		.flatMap((text) => (text ?? "").split("|"))
		.map((text) => text.trim())
		// "erä" (limited batch) is on most tiles, and the single price is shown as the regular one
		.filter((text) => text && !/^(erä|hinta yksittäin)/i.test(text));

	return {
		id: String(tile.productId),
		name: tile.fullTitle,
		category,
		price: price && bundle === 1 ? price.price : null,
		perKg: price?.prefix === "€/kg",
		...(middleAisle && { middleAisle }),
		...(price && bundle > 1 && { multiBuy: { quantity: bundle, price: price.price } }),
		...(reduced && {
			regularPrice: Math.round((oldPrice / bundle) * 100) / 100,
			savingPercent: Math.round((1 - price.price / oldPrice) * 100),
		}),
		...(details.length > 0 && { details: details.join(" · ") }),
		...(plus && { needsApp: "Lidl Plus" }),
		...(tile.storeStartDate && { validFrom: isoDay(new Date(tile.storeStartDate * 1000)) }),
		...(tile.storeEndDate && { validUntil: isoDay(new Date(tile.storeEndDate * 1000)) }),
		url: tile.canonicalUrl?.startsWith("/") ? `${ORIGIN}${tile.canonicalUrl}` : null,
	};
}

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };

function unescapeHtml(text: string): string {
	return text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, dec, hex, name) => {
		if (dec) return String.fromCodePoint(Number(dec));
		if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
		return ENTITIES[name] ?? whole;
	});
}

function readTiles(tiles: (() => unknown)[], source: string): ShopOffer[] {
	const offers: ShopOffer[] = [];
	let unreadable = 0;
	for (const data of tiles) {
		try {
			const offer = readTile(TileSchema.parse(data()));
			if (offer) offers.push(offer);
		} catch (err) {
			unreadable++;
			logger.debug({ err }, "Lidl offer tile could not be read");
		}
	}
	// One odd tile is skipped; a page of them means the format changed, which must not look like
	// a week without offers
	if (unreadable > tiles.length / 2) throw new Error(`Lidl's ${source} has a new format`);
	return offers;
}

export function parseOfferPage(html: string): ShopOffer[] {
	const attributes = [...html.matchAll(/data-grid-data="([^"]*)"/g)];
	return readTiles(
		attributes.map(
			([, attribute]) =>
				() =>
					JSON.parse(unescapeHtml(attribute ?? "")),
		),
		"offer page",
	);
}

export function parseSearchPage(json: unknown): {
	offers: ShopOffer[];
	items: number;
	total: number;
} {
	const { items, numFound } = SearchSchema.parse(json);
	const offers = readTiles(
		items.map((item) => () => item.gridbox?.data),
		"product search",
	);
	return {
		// The search also has the everyday range Lidl shows on its site, which has no start date
		offers: offers.filter((offer) => offer.validFrom),
		items: items.length,
		total: numFound,
	};
}

// The page addresses change weekly, so they are read from the home page. Theme pages ("Maukas
// joulu. Se kannattaa.") hold offers as well.
export function findOfferPages(html: string): string[] {
	const pages = new Map<string, string>();
	for (const [path, id] of html.matchAll(
		/\/c\/(?:store\/)?[\w-]*(?:tarjoukset|superviikonloppu|se-kannattaa)[\w-]*\/(a\d+)/g,
	)) {
		if (id && !pages.has(id)) pages.set(id, path);
	}
	return [...pages.values()].slice(0, MAX_PAGES);
}

async function get(path: string): Promise<Response> {
	const response = await fetch(`${ORIGIN}${path}`, {
		headers: { "User-Agent": UA, "Accept-Language": "fi" },
		signal: AbortSignal.timeout(TIMEOUT),
	});
	if (!response.ok) throw new Error(`Lidl HTTP ${response.status}`);
	return response;
}

async function fetchPageOffers(): Promise<ShopOffer[]> {
	const pages = findOfferPages(await (await get("/")).text());
	if (pages.length === 0) throw new Error("Lidl's home page links to no offer pages");
	const offers: ShopOffer[] = [];
	for (const page of pages) offers.push(...parseOfferPage(await (await get(page)).text()));
	return offers;
}

async function fetchSearchOffers(): Promise<ShopOffer[]> {
	const offers: ShopOffer[] = [];
	let offset = 0;
	for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
		const query = new URLSearchParams({
			q: "*",
			assortment: "FI",
			locale: "fi_FI",
			version: "v2.0.0",
			fetchsize: String(SEARCH_PAGE_SIZE),
			offset: String(offset),
		});
		const found = parseSearchPage(await (await get(`/q/api/search?${query}`)).json());
		offers.push(...found.offers);
		offset += found.items;
		if (found.items === 0 || offset >= found.total) break;
	}
	return offers;
}

export async function fetchOffers(): Promise<ShopOffer[]> {
	const [onPages, inSearch] = await Promise.all([fetchPageOffers(), fetchSearchOffers()]);
	const offers = new Map<string, ShopOffer>();
	for (const offer of [...onPages, ...inSearch]) {
		// The same product can be on offer again next week at another price
		const key = `${offer.id}|${offer.validFrom ?? ""}`;
		if (!offers.has(key)) offers.set(key, offer);
	}
	logger.info(
		{ onPages: onPages.length, inSearch: inSearch.length, offers: offers.size },
		"Lidl offers read",
	);
	return [...offers.values()];
}
