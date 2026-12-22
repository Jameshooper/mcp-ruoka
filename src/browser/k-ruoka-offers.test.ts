import { afterEach, expect, setSystemTime, test } from "bun:test";
import { costProduct } from "../costing.ts";
import { fetchOffers, parseSearchResponse } from "./k-ruoka.ts";

afterEach(() => {
	setSystemTime();
});

const period = { startDate: "2026-12-16T22:00:00.000Z", endDate: "2026-12-24T21:59:59.000Z" };

function search(pricing: object, name = "Lohifilee 500 g", category = "Kala ja merenelävät") {
	const product = {
		ean: "1",
		localizedName: { finnish: name },
		mobilescan: { pricing },
		category: { localizedName: { finnish: category } },
	};
	return parseSearchResponse({ result: [{ id: "1", product }] }, "lohi", "N158");
}
const normal = { price: 5, unitPrice: { value: 10, unit: "kg", contentSize: 0.5 } };

test("K-Ruoka: a price cut becomes the price, only while it runs", () => {
	setSystemTime(new Date("2026-12-22T10:00:00Z"));
	const discount = { price: 4, discountType: "STANDARD", ...period };
	expect(search({ normal, discount }).products[0]).toMatchObject({
		price: 4,
		unitPrice: "8,00 €/kg",
		offer: { label: "Tarjous", regularPrice: 5, validUntil: "2026-12-24" },
	});
	setSystemTime(new Date("2026-12-25T10:00:00Z"));
	const after = search({ normal, discount }).products[0];
	expect(after).toMatchObject({ price: 5, unitPrice: "10,00 €/kg" });
	expect(after?.offer).toBeUndefined();
	setSystemTime(new Date("2026-12-10T10:00:00Z"));
	expect(search({ normal, discount }).products[0]?.price).toBe(5);
});

test("K-Ruoka: a Plussa bundle is marked and counted in the cost", () => {
	setSystemTime(new Date("2026-12-22T10:00:00Z"));
	const batch = { price: 8.5, amount: 2, discountType: "PLUSSA", ...period };
	const product = search({ normal, batch }).products[0];
	expect(product).toMatchObject({
		price: 5,
		offer: {
			label: "Plussa-etu 2 kpl = 8,50 €",
			multiBuy: { quantity: 2, price: 8.5 },
			needsCard: "Plussa",
		},
	});
	if (!product) throw new Error("no product");
	expect(costProduct(product, { amount: 1, unit: "kg" })).toMatchObject({ basketCost: 8.5 });
	expect(costProduct(product, { amount: 500, unit: "g" })).toMatchObject({ basketCost: 5 });
});

test("K-Ruoka: an offer in an unknown shape leaves the normal price", () => {
	const product = search({ normal, discount: { price: "4 €" }, batch: { price: 8 } }).products[0];
	expect(product?.price).toBe(5);
	expect(product?.offer).toBeUndefined();
});

test("K-Ruoka: the store's offers are gathered from searches, once each and food only", async () => {
	setSystemTime(new Date("2026-12-22T10:00:00Z"));
	const batch = { price: 8, amount: 2, discountType: "PLUSSA", ...period };
	const asked: boolean[] = [];
	const offers = await fetchOffers(
		"N158",
		async (query, _store, _limit, onlyDiscounted) => {
			asked.push(onlyDiscounted === true);
			if (query === "kala") {
				return search({ normal, batch }, "Matkalaukku", "Vapaa-aika ja urheilu");
			}
			// An ordinary price cut is not a Plussa offer
			if (query === "maito") {
				const discount = { price: 4, discountType: "STANDARD", ...period };
				return search({ normal, discount }, "Maito 1 l", "Maito, juusto, munat ja rasvat");
			}
			return search(query === "lohi" ? { normal, batch } : { normal });
		},
		0,
	);
	expect(asked.length).toBeGreaterThan(30);
	expect(asked.every(Boolean)).toBe(true);
	expect(offers).toEqual([
		expect.objectContaining({
			name: "Lohifilee 500 g",
			category: "Fish",
			price: 5,
			savingPercent: 20,
			needsCard: "Plussa",
		}),
	]);
});
