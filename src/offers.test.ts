import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSearchResponse } from "./browser/alko.ts";
import { resetGuardForTests, tuning } from "./browser/http-retry.ts";
import { findOfferPages, parseOfferPage } from "./browser/lidl.ts";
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
	expect(offers).toHaveLength(4);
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
