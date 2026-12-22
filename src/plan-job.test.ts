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
	"basmatiriisi 1 kg": [{ name: "Basmatiriisi 1 kg", price: 4, unitPrice: "4,00 €/kg", id: "915" }],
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
		const products = (SHELF[query.toLowerCase()] ?? []).map((p) => ({
			...p,
			imageUrl: null,
			brand: null,
			category: null,
			url: null,
		}));
		return { products, totalCount: products.length, query, storeId, chain };
	},
}));

const { findRecipe, saveRecipe } = await import("./recipe-book.ts");
const { findPlan, listPlans, setChecked } = await import("./plan-book.ts");
const { planJob } = await import("./plan-job.ts");
const { dinnersByDate } = await import("./dinners.ts");
const { handleUiRequest } = await import("./ui-server.ts");

const realFetch = globalThis.fetch;
const { RUOKA_DEFAULT_STORE_ID: oldStore, RUOKA_DATA_DIR: oldDir } = process.env;
let dir = "";

beforeAll(() => {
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
	dir = await mkdtemp(join(tmpdir(), "ruoka-plan-job-"));
	process.env.RUOKA_DATA_DIR = dir;
	await saveRecipe({
		name: "Pesto rice",
		servings: 2,
		steps: ["Cook"],
		tags: ["dinner"],
		protein: "vegetarian",
		vegetables: true,
		ingredients: [
			{ english: "rice", finnish: ["riisi"], quantity: { amount: 500, unit: "g" } },
			{
				english: "pesto",
				finnish: ["pesto", "basilikakastike"],
				quantity: { amount: 100, unit: "g" },
			},
		],
	});
});

afterAll(async () => {
	globalThis.fetch = realFetch;
	if (oldStore === undefined) delete process.env.RUOKA_DEFAULT_STORE_ID;
	else process.env.RUOKA_DEFAULT_STORE_ID = oldStore;
	if (oldDir === undefined) delete process.env.RUOKA_DATA_DIR;
	else process.env.RUOKA_DATA_DIR = oldDir;
	await rm(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown) =>
	handleUiRequest(
		new Request(`http://x/${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

async function finished() {
	for (let n = 0; n < 500; n++) {
		const job = planJob();
		if (job && job.status !== "running") return job;
		await Bun.sleep(5);
	}
	throw new Error("the job did not finish");
}

test("a recipe's shopping list is scaled and saved, starts unticked, and is no dinner plan", async () => {
	expect((await post("api/shopping-list", { recipe: "pesto-rice", servings: 4 })).status).toBe(202);
	const job = await finished();
	expect(job.status).toBe("done");
	const plan = await findPlan(job.plan ?? "");
	expect(plan).toMatchObject({ name: "Shopping: Pesto rice", kind: "shopping" });
	expect(plan?.toBuy.lines[0]).toMatchObject({ productId: "911", needed: "1 kg", cost: 2.75 });
	await setChecked(job.plan ?? "", ["911"]);
	await post("api/shopping-list", { recipe: "pesto-rice", servings: 2 });
	await finished();
	expect((await findPlan(job.plan ?? ""))?.checked).toEqual([]);
	expect(dinnersByDate(await listPlans()).size).toBe(0);

	expect((await post("api/shopping-list", { recipe: "nothing", servings: 2 })).status).toBe(400);
});

test("a plan is built, its price refreshed in place, and a product changed in plan and recipe", async () => {
	const meal = { name: "Wed 23 Dec dinner", date: "2026-12-23", recipe: "pesto-rice", servings: 2 };
	expect((await post("api/plans", { name: "Week", budget: 20, meals: [meal] })).status).toBe(202);
	const id = (await finished()).plan ?? "";
	const built = await findPlan(id);
	expect(built).toMatchObject({ budget: 20, toBuy: { total: 2.75 } });
	expect(built?.meals[0]).toMatchObject({ date: "2026-12-23", dish: "Pesto rice" });
	await setChecked(id, ["911"]);

	await post(`api/plans/${id}/refresh`, {});
	expect((await finished()).status).toBe("done");
	const refreshed = await findPlan(id);
	expect(refreshed?.pricedAt).toBeDefined();
	expect(refreshed).toMatchObject({
		updatedAt: built?.updatedAt ?? "",
		checked: ["911"],
		budget: 20,
	});

	const product = { id: "915", name: "Basmatiriisi 1 kg" };
	expect((await post(`api/plans/${id}/product`, { ingredient: "rice", product })).status).toBe(202);
	await finished();
	const swapped = await findPlan(id);
	expect(swapped?.toBuy).toMatchObject({ total: 4, lines: [{ productId: "915" }] });
	expect((await findRecipe("pesto-rice"))?.ingredients[0]?.product).toEqual(product);
	expect((await post(`api/plans/${id}/product`, { ingredient: "caviar", product })).status).toBe(
		404,
	);
});

test("refused lookups leave the saved plan as it was", async () => {
	const meal = { name: "Wed", date: "2026-12-23", recipe: "pesto-rice", servings: 2 };
	await post("api/plans", { name: "Week", meals: [meal] });
	const id = (await finished()).plan ?? "";
	refusing = true;
	await post(`api/plans/${id}/refresh`, {});
	const job = await finished();
	expect(job).toMatchObject({ status: "error" });
	expect(job.error).toContain("lookups failed");
	expect(await findPlan(id)).toMatchObject({ toBuy: { total: 2.75 } });
	expect((await findPlan(id))?.pricedAt).toBeUndefined();
});

test("product search leaves out Xtra and names the allergens on a label", async () => {
	const answer = await handleUiRequest(new Request("http://x/api/products?q=pesto"));
	expect(await answer.json()).toMatchObject({
		products: [{ id: "913", allergens: expect.arrayContaining(["cashew"]) }],
	});
	expect((await handleUiRequest(new Request("http://x/api/products?q="))).status).toBe(400);
});
