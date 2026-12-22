import { expect, test } from "bun:test";
import { isAvoidedBrand } from "./brands.ts";
import { costProduct, offerSaving } from "./costing.ts";
import { quantityAmount } from "./nutrition.ts";
import { choosePack, type MergedIngredient } from "./planner.ts";
import type { Product } from "./types.ts";

const product = (p: Partial<Product>): Product => ({
	name: "x",
	price: null,
	unitPrice: null,
	id: "1",
	imageUrl: null,
	brand: null,
	category: null,
	...p,
});

const trout = product({ price: 24.9, unitPrice: "24,90 €/kg", soldByWeight: true });
const onion = product({ price: 0.18, unitPrice: "1,29 €/kg", pieceWeightKg: 0.136 });
const potato = product({
	price: 1.59,
	unitPrice: "0,80 €/kg",
	offer: { label: "2 kpl = 3 €", multiBuy: { quantity: 2, price: 3 } },
});

test("counter goods cost the weight you need, with nothing left over", () => {
	expect(costProduct(trout, { amount: 400, unit: "g" })).toEqual({
		status: "ok",
		packSize: "400 g",
		packages: 1,
		basketCost: 9.96,
		usedCost: 9.96,
	});
	const item: MergedIngredient = {
		key: "k",
		english: "trout",
		finnish: ["kirjolohi"],
		pantry: false,
		dimension: "mass",
		need: 0.4,
		uses: [{ meal: "Mon", quantity: { amount: 400, unit: "g" } }],
	};
	expect(choosePack([trout], item, "cheapest")).toMatchObject({ cost: 9.96, leftover: 0 });
});

test("loose produce can be priced and weighed by the piece, packs of unknown count cannot", () => {
	expect(costProduct(onion, { amount: 2, unit: "pcs" })).toMatchObject({
		packages: 2,
		basketCost: 0.36,
	});
	expect(quantityAmount({ amount: 2, unit: "pcs" }, onion.pieceWeightKg)?.amount).toBeCloseTo(272);
	expect(costProduct(potato, { amount: 2, unit: "pcs" }).status).toBe("unit_mismatch");
	expect(quantityAmount({ amount: 2, unit: "pcs" })).toBeNull();
});

test("packs sold by weight or piece are priced for the way a recipe counts them", () => {
	const pack = (name: string, price: number, unitPrice: string, pieceWeightKg?: number) => ({
		name,
		price,
		unitPrice,
		...(pieceWeightKg && { pieceWeightKg }),
	});
	const eggs = pack("Kotimaista vapaan kanan munat M10 580g", 2.45, "4,22 €/kg");
	expect(costProduct(eggs, { amount: 2, unit: "pcs" })).toMatchObject({
		packages: 1,
		usedCost: 0.49,
	});
	const wraps = pack("Tortilla Original Medium 8-pack", 1.45, "4,53 €/kg");
	expect(costProduct(wraps, { amount: 10, unit: "pcs" })).toMatchObject({ packages: 2 });
	// Twelve 10 g cubes make 6 l
	const cubes = pack("Coop kanaliemikuutiot 120 g 12 kpl", 0.83, "6,92 €/kg");
	expect(costProduct(cubes, { amount: 500, unit: "ml" })).toMatchObject({
		packSize: "6 l",
		usedCost: 0.07,
	});
	const basil = pack("Kotimaista basilika", 1.48, "1,48 €/pce");
	expect(costProduct(basil, { amount: 30, unit: "g" })).toMatchObject({ packages: 2 });
	expect(costProduct(basil, { amount: 1, unit: "pcs" })).toMatchObject({ basketCost: 1.48 });
	const lemon = pack("Coop sitruuna", 0.5, "3,33 €/kg", 0.15);
	expect(costProduct(lemon, { amount: 90, unit: "ml" })).toMatchObject({ packages: 2 });
	const cream = pack("Crème fraîche 200g", 1.05, "5,25 €/kg");
	expect(costProduct(cream, { amount: 100, unit: "ml" })).toMatchObject({ usedCost: 0.53 });
	const cucumber = pack("Coop kurkku", 1, "1,00 €/pce");
	expect(costProduct(cucumber, { amount: 100, unit: "g" }).status).toBe("unit_mismatch");
});

test("a bundle deal applies to full bundles only", () => {
	const cost = (kg: number) => {
		const result = costProduct(potato, { amount: kg, unit: "kg" });
		if (result.status !== "ok") throw new Error(result.status);
		return result;
	};
	expect([cost(2), cost(4), cost(6)].map((c) => [c.packages, c.basketCost])).toEqual([
		[1, 1.59],
		[2, 3],
		[3, 4.59],
	]);
	expect(cost(4).usedCost).toBeLessThanOrEqual(3.02);
	expect(offerSaving(potato, cost(4))).toBe(0.18);
	expect(offerSaving(potato, cost(2))).toBe(0);
});

test("a price offer saves the difference to the normal price", () => {
	const salmon = product({
		price: 20,
		unitPrice: "20,00 €/kg",
		soldByWeight: true,
		offer: { label: "Kampanja", regularPrice: 30 },
	});
	const cost = costProduct(salmon, { amount: 500, unit: "g" });
	expect(cost.status === "ok" && offerSaving(salmon, cost)).toBe(5);
});

test("avoided brands match the brand or the start of the name, not a word inside it", () => {
	const named = (name: string, brand: string | null = null) =>
		isAvoidedBrand(product({ name, brand }), ["Xtra"]);
	expect(named("Tomaattimurska", "XTRA")).toBe(true);
	expect(named("Xtra tomaattimurska")).toBe(true);
	expect(named("Mutti xtra virgin", "Mutti")).toBe(false);
	expect(named("Xtravaganza keksi")).toBe(false);
});
