import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { logger } from "./logger.ts";
import { listRecipes, type Recipe, setRecipePrice } from "./recipe-book.ts";
import { priceIngredients } from "./tools/recipe.ts";

// Prices saved recipes at the default store in the background: a hundred recipes take minutes,
// far longer than a tool call or a page may wait.

// The household's standing rules, which a job without a chat cannot be told
const AVOID = {
	brands: ["Xtra"],
	allergens: ["cashew", "kasjupähkin", "pähkin", "walnut", "peanut", "maapähkin"],
};
// Mutable so tests can run without real delays
export const tuning = { retryPauseMs: 60_000 };
// The store refusing every lookup will not improve by asking about the next recipe
const MAX_FAILED_IN_A_ROW = 3;

const PricedIngredientSchema = z.object({
	english: z.string(),
	finnish: z.array(z.string()),
	term: z.string().nullable(),
	product: z
		.object({
			id: z.string(),
			name: z.string(),
			price: z.number().nullable(),
			unitPrice: z.string().nullable(),
		})
		.nullable(),
	allergens: z.enum(["no_match", "unknown"]).nullable(),
	problem: z
		.enum(["not found", "avoided allergen", "no amount", "no comparable price", "lookup failed"])
		.optional(),
});

const ReportSchema = z.object({
	startedAt: z.string(),
	finishedAt: z.string().optional(),
	error: z.string().optional(),
	total: z.number(),
	recipes: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			priced: z.boolean(),
			ingredients: z.array(PricedIngredientSchema),
		}),
	),
});
export type PricingReport = z.infer<typeof ReportSchema>;

export const PRICING_SCOPES = ["unpriced", "incomplete", "all"] as const;
export type PricingScope = (typeof PRICING_SCOPES)[number];

let running: PricingReport | null = null;

const reportFile = () =>
	join(process.env.RUOKA_DATA_DIR ?? join(homedir(), ".mcp-ruoka"), "pricing-report.json");

async function saveReport(report: PricingReport): Promise<void> {
	const file = reportFile();
	await mkdir(dirname(file), { recursive: true });
	await writeFile(`${file}.tmp`, JSON.stringify(report));
	await rename(`${file}.tmp`, file);
}

export async function pricingReport(): Promise<{
	running: boolean;
	report: PricingReport | null;
}> {
	if (running) return { running: true, report: running };
	try {
		return {
			running: false,
			report: ReportSchema.parse(JSON.parse(await readFile(reportFile(), "utf8"))),
		};
	} catch {
		// None yet, or unreadable: it only describes the last run, and the next one replaces it
		return { running: false, report: null };
	}
}

function inScope(recipe: Recipe, scope: PricingScope | readonly string[]): boolean {
	if (typeof scope !== "string") return scope.includes(recipe.id);
	if (scope === "all") return true;
	if (!recipe.estimatedCost) return true;
	return scope === "incomplete" && recipe.estimatedCost.complete === false;
}

async function run(
	recipes: Recipe[],
	store: { id: string; name?: string | undefined },
	report: PricingReport,
): Promise<void> {
	let failed = 0;
	for (const recipe of recipes) {
		const attempt = () => priceIngredients(recipe.ingredients, recipe.servings, store, AVOID);
		const refused = (r: Awaited<ReturnType<typeof attempt>>) =>
			r.ingredients.some((i) => i.problem === "lookup failed");
		let result = await attempt();
		if (refused(result)) {
			await Bun.sleep(tuning.retryPauseMs);
			result = await attempt();
		}
		// A price with failed lookups in it would look like a cheap recipe
		const usable = !refused(result);
		const priced =
			usable && result.cost !== null ? await setRecipePrice(recipe, result.cost) : false;
		report.recipes.push({
			id: recipe.id,
			name: recipe.name,
			priced,
			ingredients: result.ingredients,
		});
		failed = usable ? 0 : failed + 1;
		if (failed >= MAX_FAILED_IN_A_ROW) {
			throw new Error("The store is refusing lookups. Try again in a few minutes.");
		}
	}
}

// Returns how many recipes will be priced, or null when a run is already going
export async function startPricing(
	scope: PricingScope | readonly string[],
): Promise<{ total: number } | null> {
	const id = process.env.RUOKA_DEFAULT_STORE_ID;
	if (!id) throw new Error("No default store is set.");
	if (running) return null;
	const report: PricingReport = { startedAt: new Date().toISOString(), total: 0, recipes: [] };
	running = report;
	let recipes: Recipe[];
	try {
		recipes = (await listRecipes()).filter((recipe) => inScope(recipe, scope));
	} catch (error) {
		running = null;
		throw error;
	}
	report.total = recipes.length;
	run(recipes, { id, name: process.env.RUOKA_DEFAULT_STORE_NAME }, report)
		.catch((err) => {
			logger.warn({ err }, "Recipe pricing stopped");
			report.error = err instanceof Error ? err.message : String(err);
		})
		.then(async () => {
			report.finishedAt = new Date().toISOString();
			await saveReport(report);
		})
		.catch((err) => logger.warn({ err }, "Could not save the pricing report"))
		.finally(() => {
			running = null;
			logger.info(
				{ total: report.total, priced: report.recipes.filter((r) => r.priced).length },
				"Recipe pricing finished",
			);
		});
	return { total: recipes.length };
}
