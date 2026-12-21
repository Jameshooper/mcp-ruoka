import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { ShopOffer } from "../types.ts";

// Lidl has no online grocery assortment in Finland, only its weekly offer pages. Each product tile
// there carries its data as JSON in an attribute.

const ORIGIN = "https://www.lidl.fi";
const TIMEOUT = 20_000;
const MAX_PAGES = 10;
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const FOOD_ROOT = "Ruoka ja muut elintarvikkeet";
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
const NOT_FOOD = new Set([
	"Lemmikkitarvikkeet",
	"Kotitalous",
	"Kosmetiikka ja hyvinvointi",
	"Kasvit ja kukat",
]);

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

const helsinkiDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Helsinki" });
export const isoDay = (date: Date): string => helsinkiDay.format(date);

function foodCategory(path: string | null | undefined): string | null {
	const [, root, group] = (path ?? "").split("/");
	if (root !== FOOD_ROOT || !group || NOT_FOOD.has(group)) return null;
	return CATEGORY_LABELS[group] ?? "Other food";
}

function readTile(tile: z.infer<typeof TileSchema>): ShopOffer | null {
	const category = foodCategory(tile.keyfacts?.wonCategoryPrimary);
	const region = Object.values(tile.regionsPrices ?? {})[0];
	const plus = region?.currentLidlPlusPrice?.price;
	const price = plus ?? region?.currentPrice;
	if (!category || !price) return null;

	const discount = price.discount?.discountText?.trim();
	// "4 kpl -35%": both prices are then for the whole bundle
	const bundle = Number(/^(\d+)\s*kpl\b/i.exec(discount ?? "")?.[1]) || 1;
	const oldPrice = price.oldPrice ?? (plus ? region?.currentPrice?.price : undefined);
	const reduced = oldPrice != null && oldPrice > price.price;
	const details = [price.packaging?.text, price.basePrice?.text]
		.flatMap((text) => (text ?? "").split("|"))
		.map((text) => text.trim())
		// "erä" (limited batch) is on most tiles, and the single price is shown as the regular one
		.filter((text) => text && !/^(erä|hinta yksittäin)/i.test(text));

	return {
		id: String(tile.productId),
		name: tile.fullTitle,
		category,
		price: bundle > 1 ? null : price.price,
		perKg: price.prefix === "€/kg",
		...(bundle > 1 && { multiBuy: { quantity: bundle, price: price.price } }),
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

export function parseOfferPage(html: string): ShopOffer[] {
	const offers: ShopOffer[] = [];
	let tiles = 0;
	let unreadable = 0;
	for (const [, attribute] of html.matchAll(/data-grid-data="([^"]*)"/g)) {
		tiles++;
		try {
			const offer = readTile(TileSchema.parse(JSON.parse(unescapeHtml(attribute ?? ""))));
			if (offer) offers.push(offer);
		} catch (err) {
			unreadable++;
			logger.debug({ err }, "Lidl offer tile could not be read");
		}
	}
	// One odd tile is skipped; a page of them means the format changed, which must not look like
	// a week without offers
	if (unreadable > tiles / 2) throw new Error("Lidl's offer page has a new format");
	return offers;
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

async function fetchPage(path: string): Promise<string> {
	const response = await fetch(`${ORIGIN}${path}`, {
		headers: { "User-Agent": UA, "Accept-Language": "fi" },
		signal: AbortSignal.timeout(TIMEOUT),
	});
	if (!response.ok) throw new Error(`Lidl HTTP ${response.status}`);
	return response.text();
}

export async function fetchOffers(): Promise<ShopOffer[]> {
	const pages = findOfferPages(await fetchPage("/"));
	if (pages.length === 0) throw new Error("Lidl's home page links to no offer pages");
	const offers = new Map<string, ShopOffer>();
	for (const page of pages) {
		for (const offer of parseOfferPage(await fetchPage(page))) {
			// The same product can be on offer again next week at another price
			const key = `${offer.id}|${offer.validFrom ?? ""}`;
			if (!offers.has(key)) offers.set(key, offer);
		}
	}
	logger.info({ pages: pages.length, offers: offers.size }, "Lidl offers read");
	return [...offers.values()];
}
