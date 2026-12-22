import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let refusing = false;
const SHELF: Record<
	string,
	Array<{ name: string; price: number; unitPrice: string; id: string }>
> = {
	riisi: [{ name: "Jasmiiniriisi 1 kg", price: 2.75, unitPrice: "2,75 €/kg", id: "911" }],
	pesto: [
		{ name: "Xtra pesto 200 g", price: 1, unitPrice: "5,00 €/kg", id: "912" },
		{ name: "Pesto cashew 200 g", price: 2, unitPrice: "10,00 €/kg", id: "913" },
	],
	basilikakastike: [
		{ name: "Basilikakastike 200 g", price: 3, unitPrice: "15,00 €/kg", id: "914" },
	],
};

mock.module("./tools/search.ts", () => ({
	registerSearchTool: () => {},
	runSearch: async (chain: string, query: string, storeId: string) => {
		if (refusing) throw new Error("HTTP 403");
		const products = (SHELF[query] ?? []).map((p) => ({
			...p,
			imageUrl: null,
			brand: null,
			category: null,
			url: null,
		}));
		return { products, totalCount: products.length, query, storeId, chain };
	},
}));

const { changeIngredients, findRecipe, listRecipes, saveRecipe } = await import("./recipe-book.ts");
const { pricingReport, startPricing, tuning } = await import("./recipe-pricing.ts");
const { problemsByIngredient } = await import("./tools/recipe-pricing.ts");

const realFetch = globalThis.fetch;
const { RUOKA_DEFAULT_STORE_ID: oldStore, RUOKA_DATA_DIR: oldDir } = process.env;
const originalTuning = { ...tuning };
let dir = "";

const base = { servings: 2, steps: ["Cook"], tags: [] };
const rice = { english: "rice", finnish: ["riisi"], quantity: { amount: 500, unit: "g" as const } };
const pesto = {
	english: "pesto",
	finnish: ["pesto", "basilikakastike"],
	quantity: { amount: 100, unit: "g" as const },
};
const nduja = {
	english: "nduja",
	finnish: ["nduja"],
	quantity: { amount: 50, unit: "g" as const },
};

beforeAll(() => {
	tuning.retryPausesMs = [1, 1];
	process.env.RUOKA_DEFAULT_STORE_ID = "613756972";
	globalThis.fetch = Object.assign(
		async (input: Request | URL | string) => {
			const url = decodeURIComponent(input instanceof Request ? input.url : String(input));
			const ean = /9\d\d/.exec(url.slice(url.indexOf("id:")))?.[0] ?? "";
			return Response.json({
				data: {
					product: {
						ean,
						storeId: "613756972",
						allergens: [],
						ingredientStatement: ean === "913" ? "Basilika, cashewpähkinä." : "Vesi.",
					},
				},
			});
		},
		{ preconnect: () => {} },
	);
});

beforeEach(async () => {
	refusing = false;
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = await mkdtemp(join(tmpdir(), "ruoka-pricing-"));
	process.env.RUOKA_DATA_DIR = dir;
});

afterAll(async () => {
	Object.assign(tuning, originalTuning);
	globalThis.fetch = realFetch;
	if (oldStore === undefined) delete process.env.RUOKA_DEFAULT_STORE_ID;
	else process.env.RUOKA_DEFAULT_STORE_ID = oldStore;
	if (oldDir === undefined) delete process.env.RUOKA_DATA_DIR;
	else process.env.RUOKA_DATA_DIR = oldDir;
	await rm(dir, { recursive: true, force: true });
});

async function finished() {
	for (let n = 0; n < 500; n++) {
		const state = await pricingReport();
		if (!state.running && state.report) return state.report;
		await Bun.sleep(5);
	}
	throw new Error("pricing did not finish");
}

test("pricing saves a price, passes over Xtra and nuts, and reports what is missing", async () => {
	await saveRecipe({ ...base, name: "Pesto rice", ingredients: [rice, pesto] });
	await saveRecipe({ ...base, name: "Nduja rice", ingredients: [rice, nduja] });
	const before = await findRecipe("pesto-rice");
	expect(await startPricing("unpriced")).toEqual({ total: 2 });
	const report = await finished();

	const recipe = await findRecipe("pesto-rice");
	// Half the rice, and half of the second search term's jar
	expect(recipe?.estimatedCost).toMatchObject({
		total: 2.88,
		basketTotal: 5.75,
		storeId: "613756972",
		complete: true,
	});
	expect(recipe?.updatedAt).toBe(before?.updatedAt ?? "");
	const sauce = report.recipes[0]?.ingredients[1];
	expect(sauce).toMatchObject({
		product: { name: "Basilikakastike 200 g" },
		allergens: "no_match",
	});

	expect((await findRecipe("nduja-rice"))?.estimatedCost?.complete).toBe(false);
	expect(problemsByIngredient(report)).toEqual([
		{ ingredient: "nduja", finnish: ["nduja"], problem: "not found", recipes: ["nduja-rice"] },
	]);
	// Only the recipe with something missing is looked at again
	expect(await startPricing("incomplete")).toEqual({ total: 1 });
	await finished();
});

test("a store that refuses lookups stops the run and saves no price", async () => {
	refusing = true;
	for (const n of [1, 2, 3, 4]) {
		await saveRecipe({ ...base, name: `Rice ${n}`, ingredients: [rice] });
	}
	await startPricing("all");
	expect(await startPricing("all")).toBeNull();
	const report = await finished();
	expect(report.error).toContain("refusing");
	expect(report.recipes).toHaveLength(1);
	expect((await listRecipes()).some((r) => r.estimatedCost)).toBe(false);
});

test("an ingredient is changed in every recipe that uses it, or only where asked", async () => {
	await saveRecipe({ ...base, name: "One", ingredients: [rice, nduja] });
	await saveRecipe({ ...base, name: "Two", ingredients: [nduja] });
	expect(
		await changeIngredients([
			{ ingredient: "Nduja", english: "chorizo", finnish: ["chorizo"] },
			{ ingredient: "chorizo", recipes: ["two"], quantity: { amount: 80, unit: "g" } },
			{ ingredient: "saffron", pantry: true },
		]),
	).toEqual([
		{ ingredient: "Nduja", recipes: ["one", "two"] },
		{ ingredient: "chorizo", recipes: ["two"] },
		{ ingredient: "saffron", recipes: [] },
	]);
	expect((await findRecipe("one"))?.ingredients).toEqual([
		rice,
		{ ...nduja, english: "chorizo", finnish: ["chorizo"] },
	]);
	expect((await findRecipe("two"))?.ingredients[0]?.quantity?.amount).toBe(80);
});
