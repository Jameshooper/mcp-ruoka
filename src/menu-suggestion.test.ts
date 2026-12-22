import { expect, test } from "bun:test";
import { suggestMenu } from "./menu-suggestion.ts";
import type { ShopOffers } from "./offers.ts";
import type { MealPlan } from "./plan-book.ts";
import type { Recipe } from "./recipe-book.ts";
import type { Protein } from "./schemas.ts";

const recipe = (id: string, protein: Protein, extra: Partial<Recipe> = {}): Recipe => ({
	id,
	name: id,
	servings: 4,
	steps: ["Cook"],
	tags: ["dinner"],
	ingredients: [{ english: id, finnish: [id], quantity: { amount: 500, unit: "g" } }],
	protein,
	vegetables: true,
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	...extra,
});

const BOOK = [
	...["b1", "b2", "b3", "b4", "b5"].map((id) => recipe(id, "red_meat", { rating: 5 })),
	...["c1", "c2", "c3", "c4"].map((id) => recipe(id, "white_meat")),
	recipe("lohi", "fish"),
	recipe("siika", "fish"),
	recipe("v1", "vegetarian"),
	recipe("v2", "vegetarian"),
	recipe("sprouts", "vegetarian", { tags: ["dinner", "side"] }),
	recipe("disliked", "fish", { rating: 1 }),
	recipe("no-veg", "fish", { vegetables: false, rating: 5 }),
];
const week = (recipes: Array<string | null>) => recipes.map((r) => ({ recipe: r, servings: 4 }));
const now = new Date("2026-12-22T12:00:00Z");
const options = { now, random: () => 0 };
const proteinOf = (id: string | null) => BOOK.find((r) => r.id === id)?.protein;

test("a suggested week has fish and white meat, red meat twice at most, and no repeats", () => {
	const menu = suggestMenu({ days: week(Array(9).fill(null)) }, BOOK, [], [], options);
	const proteins = menu.map(proteinOf);
	expect(new Set(menu).size).toBe(9);
	expect(proteins.filter((p) => p === "red_meat")).toHaveLength(2);
	expect(proteins).toContain("fish");
	expect(proteins).toContain("white_meat");
	for (const unfit of ["sprouts", "disliked", "no-veg"]) expect(menu).not.toContain(unfit);
});

test("chosen dinners stay, and the open ones make up what the week still needs", () => {
	const menu = suggestMenu({ days: week(["b1", null, "b2", null]) }, BOOK, [], [], options);
	expect([menu[0], menu[2]]).toEqual(["b1", "b2"]);
	expect([proteinOf(menu[1] ?? null), proteinOf(menu[3] ?? null)].sort()).toEqual([
		"fish",
		"white_meat",
	]);
});

test("an offer decides between equals; a recent or already shown dinner waits", () => {
	const shops: ShopOffers[] = [
		{
			shop: "s-kaupat:1",
			name: "Prisma",
			status: "ready",
			offers: [
				{
					id: "1",
					name: "Siika 500 g",
					category: "Fish",
					price: 5,
					perKg: false,
					savingPercent: 40,
					url: null,
				},
			],
		},
	];
	const open = { days: week(["b1", "c1", null]) };
	expect(suggestMenu(open, BOOK, [], shops, options)[2]).toBe("siika");
	expect(suggestMenu({ ...open, avoid: ["siika"] }, BOOK, [], shops, options)[2]).toBe("lohi");
	const eaten: Pick<MealPlan, "updatedAt"> & { meals: MealPlan["meals"] } = {
		updatedAt: "2026-12-15T00:00:00Z",
		meals: [{ name: "Wed", servings: 4, recipe: "siika", steps: [], ingredients: [] }],
	};
	const plan: MealPlan = {
		id: "p",
		name: "p",
		createdAt: eaten.updatedAt,
		checked: [],
		store: { chain: "s-kaupat", storeId: "1" },
		toBuy: { total: 0, lines: [] },
		pantry: { total: 0, lines: [] },
		balance: { balanced: true, issues: [], counts: {} },
		nutrition: { average: null, missing: [] },
		missing: [],
		unquantified: [],
		waste: { leftoverValue: 0 },
		pooling: { saved: 0 },
		...eaten,
	};
	expect(suggestMenu(open, BOOK, [plan], shops, options)[2]).toBe("lohi");
});

test("days that cannot be filled stay open", () => {
	const menu = suggestMenu({ days: week([null, null]) }, [recipe("lohi", "fish")], [], [], options);
	expect(menu).toEqual(["lohi", null]);
});
