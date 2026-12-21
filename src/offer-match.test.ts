import { expect, test } from "bun:test";
import { isOfferFor, recipesOnOffer } from "./offer-match.ts";
import type { ShopOffers } from "./offers.ts";
import type { Ingredient } from "./schemas.ts";
import { offerLine } from "./tools/offers.ts";
import type { ShopOffer } from "./types.ts";

const offer = (name: string, extra: Partial<ShopOffer> = {}): ShopOffer => ({
	id: name,
	name,
	category: "Fruit and vegetables",
	price: 2,
	perKg: false,
	savingPercent: 20,
	url: null,
	...extra,
});

test("an offer matches the food an ingredient asks for, however the shop writes it", () => {
	const pairs: [string[], string][] = [
		[["lohifile", "lohi"], "Coop Ruodoton lohifilee pakaste ASC n1kg"],
		[["kotimaista porkkana"], "Porkkanapussi 2 kg Karotia"],
		[["peruna"], "Kotimainen Jazzy-peruna"],
		[["tomaatti"], "Terttukirsikkatomaatti"],
		[["happamat omenat", "omena"], "Punainen omena"],
		[["kananrintafilee"], "KARINIEMEN Kananpojan rintafilee 500 g"],
		[["savulohi"], "Hätälä Savulohifilee"],
		[["juhlakinkku tuoresuolattu"], "Kotimaista tuoresuolattu juhlakinkku luuton n5kg"],
	];
	for (const [terms, name] of pairs)
		expect([name, isOfferFor(terms, offer(name))]).toEqual([name, true]);
});

test("another product with the same word in its name is not a match", () => {
	const pairs: [string[], string][] = [
		[["naudan jauheliha"], "REILU Possun jauheliha"],
		[["lohi"], "ISOKARI Kylmäsavulohifilee"],
		[["lohi"], "Kalaneuvos Kirjolohi tuore kokonainen"],
		[["sipuli"], "LET'S HAVE A PARTY! Sipulirenkaat"],
		[["sipuli"], "Kotimainen punasipuli"],
		[["tomaattimurska"], "MATRIKET Kotimainen tomaatti"],
		[["rintafilee"], "DELUXE Savustettu kalkkunan rintafilee"],
		[["jauhoinen peruna"], "Kotimainen Jazzy-peruna"],
		[["maito"], "Karl Fazer maitosuklaa"],
	];
	for (const [terms, name] of pairs)
		expect([name, isOfferFor(terms, offer(name))]).toEqual([name, false]);
	expect(isOfferFor(["omena"], offer("Mustikka omena mehu", { category: "Drinks" }))).toBe(false);
	expect(isOfferFor(["peruna"], offer("Peruna", { middleAisle: true }))).toBe(false);
});

const ingredient = (finnish: string, amount: number, pantry?: boolean): Ingredient => ({
	english: finnish,
	finnish: [finnish],
	quantity: { amount, unit: "g" },
	...(pantry && { pantry }),
});

test("recipes on offer: today's reductions only, and a big discounted main outranks cheap carrots", () => {
	const shops: ShopOffers[] = [
		{
			shop: "s",
			name: "Prisma",
			status: "ready",
			offers: [offer("Lohifilee", { savingPercent: 47 }), offer("Porkkana", { savingPercent: 11 })],
		},
		{
			shop: "lidl",
			name: "Lidl",
			status: "ready",
			offers: [
				offer("Lohifilee", { savingPercent: 10 }),
				offer("Avokado", { validFrom: "2026-12-28" }),
				offer("Smetana", { savingPercent: undefined }),
			],
		},
	];
	const recipes = [
		{ id: "soup", ingredients: [ingredient("lohi", 1200), ingredient("porkkana", 400)] },
		{ id: "carrots", ingredients: [ingredient("porkkana", 800)] },
		{ id: "next-week", ingredients: [ingredient("avokado", 300)] },
		{ id: "not-reduced", ingredients: [ingredient("smetana", 300)] },
		{ id: "staple", ingredients: [ingredient("porkkana", 300, true)] },
	];
	const found = recipesOnOffer(recipes, new Date("2026-12-22T10:00:00Z"), shops);
	expect(Object.keys(found.recipes)).toEqual(["soup", "carrots"]);
	expect(found.recipes.soup?.offers.map((o) => `${o.ingredient} ${o.shopName}`)).toEqual([
		"lohi Prisma",
		"lohi Lidl",
		"porkkana Prisma",
	]);
	expect(found.recipes.soup?.score).toBe(47 * 1200 + 11 * 400);
	expect(found.recipes.carrots?.score).toBe(11 * 800);
	expect(found.shops[0]).toEqual({ shop: "s", name: "Prisma", status: "ready" });
	const later = recipesOnOffer(recipes, new Date("2026-12-28T10:00:00Z"), shops);
	expect(Object.keys(later.recipes)).toContain("next-week");
});

test("the offer line Claude reads carries the price, saving, app and dates", () => {
	expect(
		offerLine(
			offer("Lohifilee", {
				price: 8.89,
				perKg: true,
				savingPercent: 10,
				needsApp: "Lidl Plus",
				validFrom: "2026-12-17",
				validUntil: "2026-12-24",
			}),
		),
	).toBe("Lohifilee, 8.89 €/kg, -10%, needs the Lidl Plus app, from 2026-12-17, until 2026-12-24");
	expect(offerLine(offer("Pulla", { price: null, multiBuy: { quantity: 3, price: 2 } }))).toContain(
		"3 for 2.00 €",
	);
});
