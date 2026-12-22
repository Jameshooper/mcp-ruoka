import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { changeIngredients } from "../recipe-book.ts";
import {
	PRICING_SCOPES,
	type PricingReport,
	pricingReport,
	startPricing,
} from "../recipe-pricing.ts";
import { IngredientSchema } from "../schemas.ts";

const text = (value: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

// One entry per ingredient rather than per recipe: fixing it once fixes every recipe that uses it
export function problemsByIngredient(report: PricingReport) {
	const problems = new Map<
		string,
		{ ingredient: string; finnish: string[]; problem: string; recipes: string[] }
	>();
	for (const recipe of report.recipes) {
		for (const { english, finnish, problem } of recipe.ingredients) {
			if (!problem) continue;
			const key = `${english.toLowerCase()}|${problem}|${finnish.join()}`;
			const known = problems.get(key);
			if (known) known.recipes.push(recipe.id);
			else problems.set(key, { ingredient: english, finnish, problem, recipes: [recipe.id] });
		}
	}
	return [...problems.values()].sort((a, b) => b.recipes.length - a.recipes.length);
}

export function registerRecipePricingTools(server: McpServer): void {
	server.registerTool(
		"price_recipes",
		{
			description:
				"Price saved recipes at the user's main shop in the background, a few seconds per recipe, and save the price with each one. Xtra products and products flagged for cashew, walnut or peanut are never used. Returns at once: follow it with recipe_pricing_status. Cheaper than pricing recipes one by one with find_recipe_ingredients.",
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
			inputSchema: z.object({
				scope: z
					.enum(PRICING_SCOPES)
					.optional()
					.default("unpriced")
					.describe(
						"unpriced: recipes without a price; incomplete: also those with some ingredients not priced; all: refresh every price",
					),
				recipes: z
					.array(z.string().min(1).max(120))
					.min(1)
					.max(200)
					.optional()
					.describe("Only these recipe ids, instead of a scope"),
			}),
		},
		async ({ scope, recipes }) => {
			const started = await startPricing(recipes ?? scope);
			return text(started ? { started: true, ...started } : { alreadyRunning: true });
		},
	);

	server.registerTool(
		"recipe_pricing_status",
		{
			description:
				"Progress of price_recipes, or the result of its last run: how many recipes got a price and, per ingredient, what could not be found or priced and which recipes use it. For a missing product, look at other stores and then suggest an alternative; change recipes with change_recipe_ingredients only once the user agrees.",
			annotations: { readOnlyHint: true },
			inputSchema: z.object({}),
		},
		async () => {
			const { running, report } = await pricingReport();
			if (!report) return text({ running, note: "No recipes have been priced yet." });
			return text({
				running,
				total: report.total,
				done: report.recipes.length,
				priced: report.recipes.filter((r) => r.priced).length,
				...(report.error && { error: report.error }),
				problems: problemsByIngredient(report),
			});
		},
	);

	server.registerTool(
		"change_recipe_ingredients",
		{
			description:
				"Change an ingredient in every saved recipe that uses it, or only in the given recipes, without sending the recipes again: a different product, better Finnish search terms, a missing amount, or pantry. Ask the user before swapping one food for another. The method is not changed, so mention it when the steps name the old ingredient. Run price_recipes for the changed recipes afterwards.",
			annotations: { readOnlyHint: false, destructiveHint: true },
			inputSchema: z.object({
				changes: z
					.array(
						z.object({
							ingredient: z
								.string()
								.min(1)
								.max(300)
								.describe("The ingredient's current English name, exactly as saved"),
							recipes: z
								.array(z.string().min(1).max(120))
								.max(200)
								.optional()
								.describe(
									"Recipe ids; every recipe with the ingredient when omitted. Give one recipe when setting a quantity.",
								),
							english: IngredientSchema.shape.english.optional(),
							finnish: IngredientSchema.shape.finnish.optional(),
							quantity: IngredientSchema.shape.quantity,
							pantry: z.boolean().optional(),
						}),
					)
					.min(1)
					.max(200),
			}),
		},
		async ({ changes }) => text({ changed: await changeIngredients(changes) }),
	);
}
