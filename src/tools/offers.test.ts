import { expect, test } from "bun:test";
import type { ShopOffer } from "../types.ts";
import { shopSummary } from "./offers.ts";

test("a shop with many offers shows its biggest savings and says how many are left out", () => {
	const offer = (n: number, category: string): ShopOffer => ({
		id: `${category}${n}`,
		name: `${category} ${n}`,
		category,
		price: 1,
		perKg: false,
		savingPercent: n,
		url: null,
	});
	const offers = [...Array.from({ length: 40 }, (_, n) => offer(n + 1, "Meat")), offer(5, "Fish")];
	const summary = shopSummary({ shop: "k", name: "K", status: "ready", offers });
	expect(summary.offers.Meat).toHaveLength(15);
	expect(summary.offers.Meat?.[0]).toBe("Meat 40, 1.00 €, -40%");
	expect(summary.offers.Fish).toHaveLength(1);
	expect(summary.smallerSavingsNotListed).toEqual({ Meat: 25 });
});
