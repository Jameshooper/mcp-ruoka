import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSearchResponse } from "./browser/alko.ts";
import { resetGuardForTests, tuning } from "./browser/http-retry.ts";
import { fetchOffers, findOfferPages, parseOfferPage, parseSearchPage } from "./browser/lidl.ts";
import { fetchStoreOffers, parseCategoryPages } from "./browser/s-kaupat-offers.ts";
import { currentOffers, fromStoreOffer, resetOffersForTests } from "./offers.ts";
import type { ShopOffer } from "./types.ts";

const fixture = (name: string) =>
	readFile(join(import.meta.dirname, "browser/fixtures", name), "utf8");
const realFetch = globalThis.fetch;
const originalTuning = { ...tuning };

afterEach(() => {
	globalThis.fetch = realFetch;
	Object.assign(tuning, originalTuning);
	resetGuardForTests();
	resetOffersForTests();
	setSystemTime();
});

test("Lidl: food tiles become offers, with bundles, per-kilo prices and app prices told apart", async () => {
	const offers = parseOfferPage(await fixture("lidl-offers.html"));
	const named = (name: string) => offers.find((o) => o.name === name);
	expect(named("Lohifilee")).toMatchObject({
		category: "Fish",
		price: 8.89,
		perKg: true,
		regularPrice: 9.89,
		savingPercent: 10,
		needsApp: "Lidl Plus",
		validFrom: "2026-12-17",
		validUntil: "2026-12-24",
	});
	// The page gives 10 € and 15.40 €, both for four bars
	expect(named("KARL FAZER Suklaalevy")).toMatchObject({
		price: null,
		multiBuy: { quantity: 4, price: 10 },
		regularPrice: 3.85,
		savingPercent: 35,
	});
	const chicken = named("KARINIEMEN Kananpojan marinoitu rintaleike");
	expect(chicken).toMatchObject({ category: "Meat", price: 7.99, perKg: true });
	expect(chicken?.savingPercent).toBeUndefined();
	expect(chicken?.needsApp).toBeUndefined();
	// Pet food and clothes are on the same pages
	expect(offers.filter((o) => !o.middleAisle)).toHaveLength(4);
	expect(offers.filter((o) => o.middleAisle).length).toBeGreaterThan(0);
});

test("Lidl: a changed tile format is an error, not a week without offers", () => {
	const tile = `<div data-grid-data="{&quot;title&quot;:&quot;Maito&quot;}"></div>`;
	expect(() => parseOfferPage(tile)).toThrow("new format");
});

test("Lidl: offer pages are found once each, whichever address links to them", () => {
	const home = `<a href="/c/lidl-plus-tarjoukset/a100"></a><a href="/c/store/lidl-plus-tarjoukset/a100"></a>
		<a href="/c/store/viikon-tarjoukset/a200"></a><a href="/c/store/maukas-joulu-se-kannattaa/a300"></a><a href="/c/reseptit/a400"></a>`;
	expect(findOfferPages(home)).toEqual([
		"/c/lidl-plus-tarjoukset/a100",
		"/c/store/viikon-tarjoukset/a200",
		"/c/store/maukas-joulu-se-kannattaa/a300",
	]);
});

const searchTile = (fullTitle: string, group: string, extra: object = {}) => ({
	gridbox: {
		data: {
			productId: Bun.hash.crc32(fullTitle),
			fullTitle,
			category: "Food",
			keyfacts: { wonCategoryPrimary: `Tarpeen maailmat/${group}` },
			storeStartDate: Date.parse("2026-12-17T00:00:00+02:00") / 1000,
			storeEndDate: Date.parse("2026-12-23T23:59:59+02:00") / 1000,
			regionsPrices: { 1: { currentPrice: { price: 2.49 } } },
			...extra,
		},
	},
});

test("Lidl: the product search gives the magazine's dated food, wherever Lidl has filed it", () => {
	const { offers } = parseSearchPage({
		numFound: 7,
		items: [
			searchTile("DULANO Salami", "Ruoka ja muut elintarvikkeet/Lihat/Leikkeleet"),
			searchTile("JOULUAITTA Porkkanalaatikko", "Lemmikit/Jyrsijät ja pieneläimet"),
			searchTile("Glühwein", "Alkoholijuomat/Viini/Punaviini"),
			searchTile("Koiran patee", "Ruoka ja muut elintarvikkeet/Lemmikkitarvikkeet/Koiranruoka"),
			searchTile("Neulepusero", "Muoti ja asusteet/Naistenvaatteet", { category: "NonFood" }),
			searchTile("Kahvinkeitin", "Keittiö ja kodinhoito/Keittiölaitteet", {
				category: "NonFood",
				regionsPrices: {},
			}),
			// Without dates it is the everyday range, not an offer
			searchTile("MILBONA Gouda", "Ruoka ja muut elintarvikkeet/Juustot", { storeStartDate: null }),
		],
	});
	expect(offers.filter((o) => o.middleAisle)).toMatchObject([
		{ name: "Koiran patee", category: "Pets", price: 2.49 },
		{ name: "Neulepusero", category: "Clothes", price: 2.49 },
		// Sold in several versions, so the list has no price
		{ name: "Kahvinkeitin", category: "Kitchen", price: null },
	]);
	expect(offers.filter((o) => !o.middleAisle).map((o) => [o.name, o.category])).toEqual([
		["DULANO Salami", "Meat"],
		["JOULUAITTA Porkkanalaatikko", "Other food"],
		["Glühwein", "Drinks"],
	]);
	expect(offers[0]).toMatchObject({
		price: 2.49,
		validFrom: "2026-12-17",
		validUntil: "2026-12-23",
	});
});

test("Lidl: every search page is read, and an offer that is also on an offer page is listed once", async () => {
	const html = await fixture("lidl-offers.html");
	const salami = "Ruoka ja muut elintarvikkeet/Lihat";
	const [, shared] = /data-grid-data="([^"]*Lohifilee[^"]*)"/.exec(html) ?? [];
	const lohi = JSON.parse((shared ?? "").replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
	const searchPages = [
		[searchTile("Salami", salami), { gridbox: { data: lohi } }],
		[searchTile("Kinkku", salami)],
	];
	const offsets: string[] = [];
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.pathname === "/") return new Response(`<a href="/c/viikon-tarjoukset/a1"></a>`);
			if (url.pathname !== "/q/api/search") return new Response(html);
			const offset = url.searchParams.get("offset") ?? "";
			offsets.push(offset);
			return Response.json({ numFound: 3, items: searchPages[offset === "0" ? 0 : 1] });
		},
		{ preconnect: () => {} },
	);
	const names = (await fetchOffers()).filter((o) => !o.middleAisle).map((o) => o.name);
	expect(offsets).toEqual(["0", "2"]);
	expect(names).toHaveLength(6);
	expect(names).toContain("Salami");
	expect(names).toContain("Kinkku");
	expect(names.filter((name) => name === "Lohifilee")).toHaveLength(1);
});

async function categoryPage(): Promise<unknown> {
	const search = JSON.parse(await fixture("s-kaupat-search-details.json"));
	return { data: { store: { p0: search.data.store.products } } };
}

test("S-Kaupat: a bundle offer's saving is worked out against the single price", async () => {
	const { products } = parseCategoryPages(await categoryPage());
	const product = products[0];
	if (!product) throw new Error("empty fixture");
	expect(
		fromStoreOffer({
			category: "Dry goods",
			product: {
				...product,
				price: 1.69,
				soldByWeight: undefined,
				offer: { label: "2 kpl = 3 €", multiBuy: { quantity: 2, price: 3 } },
			},
		}),
	).toMatchObject({ price: 1.69, savingPercent: 11, multiBuy: { quantity: 2, price: 3 } });
});

test("S-Kaupat: one refused page fails the read and stops asking", async () => {
	tuning.spacingMs = 0;
	let asked = 0;
	globalThis.fetch = Object.assign(
		async () => {
			asked++;
			return new Response("{}", { status: 500 });
		},
		{ preconnect: () => {} },
	);
	await expect(fetchStoreOffers("613756972")).rejects.toThrow("HTTP 500");
	expect(asked).toBeLessThanOrEqual(2);
});

test("S-Kaupat: the same product in many categories is listed once", async () => {
	tuning.spacingMs = 0;
	const body = JSON.stringify(await categoryPage());
	globalThis.fetch = Object.assign(async () => new Response(body, { status: 200 }), {
		preconnect: () => {},
	});
	const offers = await fetchStoreOffers("613756972");
	expect(offers.length).toBeGreaterThan(0);
	expect(new Set(offers.map((o) => o.product.id)).size).toBe(offers.length);
	expect(offers.every((o) => o.product.offer)).toBe(true);
});

test("Alko: only a campaign running today counts as an offer", () => {
	const item = {
		id: "1",
		name: "Alkoholiton olut",
		price: 1.59,
		campaign_start_date: "2026-09-02",
		campaign_end_date: "2026-09-29",
		lowest_30d_price: "1.7900",
	};
	const read = () => parseSearchResponse({ value: [item] }, "olut", undefined).products[0]?.offer;
	setSystemTime(new Date("2026-09-10T10:00:00Z"));
	expect(read()).toEqual({ label: "Kampanja", validUntil: "2026-09-29", lowest30DayPrice: 1.79 });
	setSystemTime(new Date("2026-12-21T10:00:00Z"));
	expect(read()).toBeUndefined();
});

const offer = (name: string, validUntil: string): ShopOffer => ({
	id: name,
	name,
	category: "Fish",
	price: 1,
	perKg: false,
	validUntil,
	url: null,
});

test("offers are read once a day; the old list stays, without ended offers, while it is renewed", async () => {
	let reads = 0;
	const source = {
		shop: "test",
		name: "Test",
		fetch: async () => {
			reads++;
			return [offer("today", "2026-12-21"), offer("later", "2026-12-24")];
		},
	};
	const monday = new Date("2026-12-21T10:00:00Z");
	expect(currentOffers(monday, [source])[0]).toMatchObject({ status: "loading", offers: [] });
	await Bun.sleep(1);
	const ready = currentOffers(monday, [source])[0];
	expect(ready?.status).toBe("ready");
	expect(ready?.offers).toHaveLength(2);
	expect(reads).toBe(1);

	const next = currentOffers(new Date("2026-12-22T10:00:00Z"), [source])[0];
	expect(next?.status).toBe("loading");
	expect(next?.offers.map((o) => o.name)).toEqual(["later"]);
	expect(reads).toBe(2);
});

test("a shop that fails says so and is left alone for a while", async () => {
	let reads = 0;
	const source = {
		shop: "down",
		name: "Down",
		fetch: async () => {
			reads++;
			throw new Error("HTTP 503");
		},
	};
	currentOffers(new Date(), [source]);
	await Bun.sleep(1);
	expect(currentOffers(new Date(), [source])[0]).toMatchObject({
		status: "error",
		error: "HTTP 503",
	});
	expect(reads).toBe(1);
});
