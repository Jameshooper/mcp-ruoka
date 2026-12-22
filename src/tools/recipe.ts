import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { isAvoidedBrand } from "../brands.ts";
import { getProductAllergens, matchAvoidTerms } from "../browser/s-kaupat-allergens.ts";
import { getProductLocation } from "../browser/s-kaupat-location.ts";
import { getProductNutrition } from "../browser/s-kaupat-nutrition.ts";
import {
	type CostResult,
	type CostTotals,
	costProduct,
	offerSaving,
	type Quantity,
	sumCosts,
} from "../costing.ts";
import { logger } from "../logger.ts";
import { type Macros, macrosFor, quantityAmount, roundMacros, sumMacros } from "../nutrition.ts";
import { AvoidBrandsSchema, type EstimatedCost, IngredientSchema } from "../schemas.ts";
import { resolveStoreName } from "../store-names.ts";
import type { Product } from "../types.ts";
import { pricingStoreNote } from "./default-store.ts";
import { runSearch } from "./search.ts";

export interface CostedProduct extends Product {
	costing?: CostResult;
	offerSaving?: number;
}

export interface IngredientResult {
	english: string;
	pantry: boolean;
	status: "found" | "not_found" | "error";
	matchedTerm: string | null;
	triedTerms: string[];
	products: CostedProduct[];
	// Candidates dropped because of their brand
	avoidedBrand?: number;
	error?: string;
}

// Stays under the ~60s limit MCP clients commonly apply to a tool call
export const CALL_BUDGET_MS = 50_000;

export async function mapPool<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			const item = items[index];
			if (item !== undefined) results[index] = await fn(item);
		}
	});
	await Promise.all(workers);
	return results;
}

interface LocationTally {
	found: number;
	none: number;
	unknown: number;
	pending: number;
}

interface DetailTallies {
	locations: LocationTally | null;
	allergens: { flagged: number; no_match: number; unknown: number; pending: number } | null;
}

interface DetailOptions {
	// null skips shelf lookups; otherwise this many top candidates per ingredient get one
	locationTopN: number | null;
	avoidTerms: string[];
}

// Lookups that miss the deadline keep running and fill the cache for the next call
export async function attachProductDetails(
	results: IngredientResult[],
	storeId: string,
	options: DetailOptions,
	deadline: number,
): Promise<DetailTallies> {
	const lookups: Promise<void>[] = [];
	const locationTargets: CostedProduct[] = [];
	const allergenTargets: CostedProduct[] = [];

	for (const result of results) {
		for (const [i, product] of result.products.entries()) {
			if (options.locationTopN !== null && i < options.locationTopN) {
				locationTargets.push(product);
				lookups.push(
					getProductLocation(product.id, storeId).then(
						(r) => {
							product.location = r.location;
							product.locationStatus = r.status;
						},
						() => {
							product.locationStatus = "unknown";
						},
					),
				);
			}
			if (options.avoidTerms.length > 0) {
				allergenTargets.push(product);
				lookups.push(
					getProductAllergens(product.id, storeId).then(
						(details) => {
							product.allergenCheck = matchAvoidTerms(details, options.avoidTerms);
						},
						(error) => {
							logger.warn({ err: error, ean: product.id }, "Allergen check failed");
							product.allergenCheck = { status: "unknown", flags: [] };
						},
					),
				);
			}
		}
	}

	const remaining = Math.max(deadline - Date.now(), 1_000);
	await Promise.race([
		Promise.all(lookups),
		new Promise<void>((resolve) => setTimeout(resolve, remaining)),
	]);

	let locations: LocationTally | null = null;
	if (options.locationTopN !== null) {
		locations = { found: 0, none: 0, unknown: 0, pending: 0 };
		for (const product of locationTargets) {
			product.locationStatus ??= "pending";
			locations[product.locationStatus]++;
		}
	}

	let allergens: DetailTallies["allergens"] = null;
	if (options.avoidTerms.length > 0) {
		allergens = { flagged: 0, no_match: 0, unknown: 0, pending: 0 };
		for (const product of allergenTargets) {
			product.allergenCheck ??= { status: "pending", flags: [] };
			allergens[product.allergenCheck.status]++;
		}
	}
	return { locations, allergens };
}

export async function resolveIngredient(
	ingredient: z.infer<typeof IngredientSchema>,
	chain: "k-ruoka" | "s-kaupat",
	storeId: string,
	limit: number,
	avoidBrands: readonly string[] = [],
): Promise<IngredientResult> {
	const triedTerms: string[] = [];
	// Own-brand products often fill the top of the list, so look further when some will be dropped
	const searchLimit = avoidBrands.length > 0 ? limit + 10 : limit;
	let avoidedBrand = 0;
	try {
		const picked = ingredient.product;
		if (picked) {
			triedTerms.push(picked.name);
			const { products } = await runSearch(chain, picked.name, storeId, 10);
			const product = products.find((p) => p.id === picked.id);
			if (product) {
				return {
					english: ingredient.english,
					pantry: ingredient.pantry === true,
					status: "found",
					matchedTerm: picked.name,
					triedTerms,
					products: [{ ...product }],
				};
			}
		}
		// Stop at the first term with hits: later terms are lower-confidence fallbacks
		// and merging them would bury the best match in noise.
		for (const term of ingredient.finnish) {
			triedTerms.push(term);
			const result = await runSearch(chain, term, storeId, searchLimit);
			const food = result.products.filter((p) => !p.nonFood);
			const allowed = food.filter((p) => !isAvoidedBrand(p, avoidBrands));
			avoidedBrand += food.length - allowed.length;
			if (allowed.length > 0) {
				return {
					english: ingredient.english,
					pantry: ingredient.pantry === true,
					status: "found",
					matchedTerm: term,
					triedTerms,
					// Copies: the search answer is cached and shared, and prices for this recipe are added
					products: allowed.slice(0, limit).map((p) => ({ ...p })),
					...(avoidedBrand > 0 && { avoidedBrand }),
				};
			}
		}
		return {
			english: ingredient.english,
			pantry: ingredient.pantry === true,
			status: "not_found",
			matchedTerm: null,
			triedTerms,
			products: [],
			...(avoidedBrand > 0 && { avoidedBrand }),
		};
	} catch (error) {
		logger.error({ err: error, ingredient: ingredient.english, chain, storeId }, "Lookup failed");
		return {
			english: ingredient.english,
			pantry: ingredient.pantry === true,
			status: "error",
			matchedTerm: null,
			triedTerms,
			products: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

type OkCost = Extract<CostResult, { status: "ok" }>;

interface CostSummary {
	servings?: number;
	currency: "EUR";
	topMatch: CostTotals;
	cheapest: CostTotals;
	uncosted: Array<{ ingredient: string; reason: string }>;
	explanation: string;
}

function okCost(product: CostedProduct): OkCost | null {
	return product.costing?.status === "ok" ? product.costing : null;
}

// The product the recipe is priced and counted with: the first safe one, except that a need in
// pieces skips bags and packs, whose number of pieces is unknown
function chosenProduct(products: CostedProduct[], quantity: Quantity): CostedProduct | undefined {
	const eligible = products.filter((p) => p.allergenCheck?.status !== "flagged");
	if (quantity.unit !== "pcs") return eligible[0];
	return eligible.find((p) => okCost(p)) ?? eligible[0];
}

function summarizeCosts(
	results: IngredientResult[],
	ingredients: Array<z.infer<typeof IngredientSchema>>,
	servings: number | undefined,
	pantry: boolean,
): CostSummary | null {
	const top: OkCost[] = [];
	const cheapest: OkCost[] = [];
	const uncosted: CostSummary["uncosted"] = [];
	let anyQuantity = false;

	for (const [i, result] of results.entries()) {
		if (result.pantry !== pantry) continue;
		const quantity = ingredients[i]?.quantity;
		if (!quantity) {
			uncosted.push({ ingredient: result.english, reason: "no quantity given" });
			continue;
		}
		anyQuantity = true;

		// A product that matches an avoided allergen must never be recommended
		const eligible = result.products.filter((p) => p.allergenCheck?.status !== "flagged");
		if (result.products.length > 0 && eligible.length === 0) {
			uncosted.push({
				ingredient: result.english,
				reason: "every candidate matches an avoided allergen",
			});
			continue;
		}

		const costed = eligible.flatMap((p) => okCost(p) ?? []);
		const chosen = chosenProduct(result.products, quantity);
		const first = chosen && okCost(chosen);
		const lowest = costed.reduce<OkCost | null>(
			(best, c) => (!best || c.basketCost < best.basketCost ? c : best),
			null,
		);
		if (first && lowest) {
			top.push(first);
			cheapest.push(lowest);
		} else {
			uncosted.push({
				ingredient: result.english,
				reason: result.status === "found" ? "price or unit not comparable" : result.status,
			});
		}
	}

	if (!anyQuantity) return null;
	return {
		...(servings && { servings }),
		currency: "EUR",
		topMatch: sumCosts(top, servings),
		cheapest: sumCosts(cheapest, servings),
		uncosted,
		explanation:
			(pantry
				? "Pantry staples only: not part of the shopping total. "
				: "Items to buy only, pantry staples excluded. ") +
			"basketTotal = whole packs you must buy; usedTotal = pro-rata cost of just the amounts the recipe uses. topMatch uses each ingredient's first usable search result, cheapest the lowest basket cost among the candidates returned; candidates matching an avoided allergen are never used.",
	};
}

// The meal's price when looked up, ready to be saved with the recipe: pro-rata over everything
// (staples included), plus the whole packs to buy
async function estimateCost(
	cost: CostSummary | null,
	pantryCost: CostSummary | null,
	{
		servings,
		chain,
		storeId,
		storeName,
	}: {
		servings: number | undefined;
		chain: "k-ruoka" | "s-kaupat";
		storeId: string;
		storeName: string | undefined;
	},
): Promise<EstimatedCost | null> {
	if (!servings || !(cost || pantryCost)) return null;
	const name = await resolveStoreName(chain, storeId, storeName);
	const total = (cost?.topMatch.usedTotal ?? 0) + (pantryCost?.topMatch.usedTotal ?? 0);
	return {
		total: Math.round(total * 100) / 100,
		perPortion: Math.round((total / servings) * 100) / 100,
		...(cost && { basketTotal: cost.topMatch.basketTotal }),
		chain,
		storeId,
		...(name && { storeName: name }),
		pricedAt: new Date().toISOString(),
		complete: (cost?.uncosted.length ?? 0) + (pantryCost?.uncosted.length ?? 0) === 0,
	};
}

export interface PricedIngredient {
	english: string;
	finnish: string[];
	term: string | null;
	product: { id: string; name: string; price: number | null; unitPrice: string | null } | null;
	allergens: "no_match" | "unknown" | null;
	// Why it is not in the price; absent when it is
	problem?:
		| "not found"
		| "avoided allergen"
		| "no amount"
		| "no comparable price"
		| "lookup failed";
}

// A saved recipe's price at an S-Kaupat store. Unlike the tool, which shows the caller the best
// term's candidates, this has nobody to ask, so a term whose products cannot be used is followed
// by the ingredient's other terms.
export async function priceIngredients(
	ingredients: Array<z.infer<typeof IngredientSchema>>,
	servings: number,
	store: { id: string; name?: string | undefined },
	avoid: { brands: readonly string[]; allergens: string[] },
): Promise<{ cost: EstimatedCost | null; ingredients: PricedIngredient[] }> {
	const priced = await mapPool(ingredients, 4, async (ingredient) => {
		const { quantity } = ingredient;
		let fallback: IngredientResult | null = null;
		for (const term of ingredient.finnish) {
			const result = await resolveIngredient(
				{ ...ingredient, finnish: [term] },
				"s-kaupat",
				store.id,
				3,
				avoid.brands,
			);
			if (result.status === "error") return result;
			await attachProductDetails(
				[result],
				store.id,
				{ locationTopN: null, avoidTerms: avoid.allergens },
				Date.now() + CALL_BUDGET_MS,
			);
			if (quantity) {
				for (const product of result.products) product.costing = costProduct(product, quantity);
			}
			const safe = result.products.filter((p) => p.allergenCheck?.status !== "flagged");
			if (quantity ? safe.some((p) => okCost(p)) : safe.length > 0) {
				// The first safe product may lack a comparable price while the next one has it
				result.products = quantity ? safe.filter((p) => okCost(p)) : safe;
				return result;
			}
			if (!fallback || (fallback.products.length === 0 && result.products.length > 0)) {
				fallback = result;
			}
		}
		return fallback ?? resolveIngredient(ingredient, "s-kaupat", store.id, 3, avoid.brands);
	});

	const report = priced.map((result, i): PricedIngredient => {
		const safe = result.products.filter((p) => p.allergenCheck?.status !== "flagged");
		const chosen = safe[0];
		const check = chosen?.allergenCheck?.status;
		const problem =
			result.status === "error"
				? "lookup failed"
				: result.products.length === 0
					? "not found"
					: !chosen
						? "avoided allergen"
						: !ingredients[i]?.quantity
							? "no amount"
							: okCost(chosen)
								? undefined
								: "no comparable price";
		return {
			english: result.english,
			finnish: ingredients[i]?.finnish ?? [],
			term: result.matchedTerm,
			product: chosen
				? {
						id: chosen.id,
						name: chosen.name,
						price: chosen.price,
						unitPrice: chosen.unitPrice,
					}
				: null,
			allergens: chosen ? (check === "no_match" ? "no_match" : "unknown") : null,
			...(problem && { problem }),
		};
	});
	const cost = await estimateCost(
		summarizeCosts(priced, ingredients, servings, false),
		summarizeCosts(priced, ingredients, servings, true),
		{ servings, chain: "s-kaupat", storeId: store.id, storeName: store.name },
	);
	return { cost, ingredients: report };
}

interface NutritionReport {
	servings?: number;
	total: Macros;
	perPortion?: Macros;
	ingredients: Array<{ ingredient: string; product: string; amount: string } & Macros>;
	notCounted: Array<{ ingredient: string; reason: string }>;
	note: string;
}

// Uses the first allergen-safe candidate that has a label table, the same product the topMatch
// cost assumes, scaled by the amount the recipe needs
async function nutritionReport(
	results: IngredientResult[],
	ingredients: Array<z.infer<typeof IngredientSchema>>,
	storeId: string,
	servings: number | undefined,
	deadline: number,
): Promise<NutritionReport> {
	const rows: NutritionReport["ingredients"] = [];
	const notCounted: NutritionReport["notCounted"] = [];

	const work = results.map(async (result, i) => {
		const quantity = ingredients[i]?.quantity;
		if (!quantity)
			return notCounted.push({ ingredient: result.english, reason: "no quantity given" });
		const eligible = result.products.filter((p) => p.allergenCheck?.status !== "flagged");
		const pieceWeightKg = chosenProduct(result.products, quantity)?.pieceWeightKg;
		const amount = quantityAmount(quantity, pieceWeightKg);
		if (!amount) {
			return notCounted.push({
				ingredient: result.english,
				reason: "quantity in pieces and no piece weight known: give grams to count it",
			});
		}
		for (const product of eligible.slice(0, 3)) {
			const nutrition = await getProductNutrition(product.id, storeId);
			if (nutrition.per100) {
				rows.push({
					ingredient: result.english,
					product: product.name,
					amount: `${Math.round(amount.amount)} ${amount.basis}`,
					...roundMacros(macrosFor(nutrition.per100, amount.amount)),
				});
				return;
			}
		}
		notCounted.push({
			ingredient: result.english,
			reason: eligible.length === 0 ? "no product found" : "no nutrition table on the candidates",
		});
	});

	let finished = false;
	await Promise.race([
		Promise.all(work).then(() => {
			finished = true;
		}),
		new Promise<void>((resolve) => setTimeout(resolve, Math.max(deadline - Date.now(), 1_000))),
	]);
	if (!finished) {
		const seen = new Set([
			...rows.map((r) => r.ingredient),
			...notCounted.map((r) => r.ingredient),
		]);
		for (const result of results) {
			if (!seen.has(result.english)) {
				notCounted.push({ ingredient: result.english, reason: "still loading: repeat the call" });
			}
		}
	}

	// Lookups finish in any order; report in the recipe's order
	const position = (name: string) => results.findIndex((r) => r.english === name);
	rows.sort((x, y) => position(x.ingredient) - position(y.ingredient));
	notCounted.sort((x, y) => position(x.ingredient) - position(y.ingredient));

	const total = sumMacros(rows);
	return {
		...(servings && { servings }),
		total: roundMacros(total),
		...(servings && {
			perPortion: roundMacros({
				kcal: total.kcal / servings,
				proteinG: total.proteinG / servings,
				carbsG: total.carbsG / servings,
				fatG: total.fatG / servings,
			}),
		}),
		ingredients: rows,
		notCounted,
		note: "Calculated from the store's per-100 g/ml label values for the raw amounts in the recipe (millilitres are treated as grams). Ingredients in notCounted are missing, so the totals are a lower bound until they are added; pass these figures to save_recipe with source store_data.",
	};
}

export function registerRecipeTool(server: McpServer): void {
	server.registerTool(
		"find_recipe_ingredients",
		{
			description:
				"Check a recipe's ingredients against one K-Ruoka or S-Kaupat store. You (the caller) translate each English ingredient into Finnish store terms; this tool searches each ingredient's terms in order against the store's selection and reports the first term that matches, with candidate products and prices. Mark staples the cook likely already owns (oil, salt, sugar, common dried spices) with pantry: true; they are still looked up and priced, but returned with pantry: true and costed separately in pantryCost, while cost covers only what must be bought, so present two lists and two totals. Give each ingredient's total quantity (scaled for the number of servings) and the servings count to also get costs: per product the packs needed and basket vs used cost, and recipe totals including per person. Pass avoidAllergens (Finnish and English terms) to check every candidate's declared allergens and ingredients and keep flagged ones out of the cost totals. Pass avoidBrands to keep brands out altogether. An allergenCheck of unknown means the store lists no label data or the lookup failed: never present it as safe. Products on offer carry `offer` (already used in the costs) and offerSaving; mention the good ones and their end date. To pick the store for a requested location, call get_stores with the city first. A product appearing here means it is in that store's selection as listed on the chain's site; real-time shelf stock is not exposed. With includeNutrition (S-Kaupat only) it also calculates the recipe's calories, protein, carbs and fat per portion from the store's nutrition labels, which is more accurate than estimating: use those figures when saving the recipe. With servings and quantities it also returns estimatedCost (the meal's price per portion and in total when looked up): pass it unchanged to save_recipe so the recipe keeps its price. With includeLocation (S-Kaupat only) the top candidate(s) per ingredient also get their in-store aisle and floor. Each carries locationStatus: found, none (the store lists no aisle), unknown (lookup failed) or pending (still loading when the call's time budget ran out: repeat the same call shortly and it will be answered from cache)." +
				pricingStoreNote(),
			annotations: { readOnlyHint: true, openWorldHint: true },
			inputSchema: z.object({
				chain: z.enum(["k-ruoka", "s-kaupat"]).describe("Which chain's store to check"),
				storeId: z.string().min(1).max(64).describe("Store ID from get_stores"),
				storeName: z
					.string()
					.min(1)
					.max(120)
					.optional()
					.describe(
						"The store's name as listed by get_stores (e.g. 'Prisma Linnainmaa'), kept with the saved price",
					),
				ingredients: z.array(IngredientSchema).min(1).max(40),
				avoidAllergens: z
					.array(z.string().min(2).max(60))
					.max(15)
					.optional()
					.describe(
						"Terms to look for in each candidate's declared allergens and ingredient list, to steer around them. Give Finnish AND English/Latin forms and stems (e.g. for cashews: ['cashew', 'cashewpähkin', 'kasjupähkin', 'pähkin']). Flagged products are reported and never chosen in the cost totals. 'no_match' is not a safety guarantee: traces are not visible here, so always check the label.",
					),
				servings: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("How many people the quantities feed; used for per-person cost."),
				includeLocation: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"S-Kaupat only: also look up the aisle ('Hyllyväli') and floor in the store for the top candidates of each ingredient.",
					),
				includeNutrition: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"S-Kaupat only: calculate calories, protein, carbs and fat for the recipe (total and per portion) from the store's nutrition labels. Needs quantities, ideally in grams, for every ingredient including pantry staples.",
					),
				locationForTopN: z
					.number()
					.int()
					.min(1)
					.max(10)
					.optional()
					.default(3)
					.describe(
						"With includeLocation: how many of each ingredient's top candidates get a shelf lookup (default: 3).",
					),
				avoidBrands: AvoidBrandsSchema,
				limitPerIngredient: z
					.number()
					.int()
					.min(1)
					.max(10)
					.optional()
					.default(3)
					.describe("Candidate products per ingredient (default: 3)"),
			}),
		},
		async ({
			chain,
			storeId,
			storeName,
			ingredients,
			servings,
			avoidAllergens,
			avoidBrands,
			limitPerIngredient,
			includeLocation,
			includeNutrition,
			locationForTopN,
		}) => {
			const deadline = Date.now() + CALL_BUDGET_MS;

			// K-Ruoka shares a single browser page, so only S-Kaupat searches run in parallel
			const results = await mapPool(ingredients, chain === "s-kaupat" ? 4 : 1, (ingredient) =>
				resolveIngredient(ingredient, chain, storeId, limitPerIngredient, avoidBrands),
			);

			const avoidTerms = avoidAllergens ?? [];
			const details =
				chain === "s-kaupat" && (includeLocation || avoidTerms.length > 0)
					? await attachProductDetails(
							results,
							storeId,
							{ locationTopN: includeLocation ? locationForTopN : null, avoidTerms },
							deadline,
						)
					: null;
			const locations = details?.locations ?? null;
			const allergens = details?.allergens ?? null;
			const allergenWarnings = results.flatMap((r) =>
				r.products
					.filter((p) => p.allergenCheck?.status === "flagged")
					.map((p) => ({
						ingredient: r.english,
						product: p.name,
						id: p.id,
						flags: p.allergenCheck?.flags ?? [],
					})),
			);

			for (const [i, result] of results.entries()) {
				const quantity = ingredients[i]?.quantity;
				if (!quantity) continue;
				for (const product of result.products) {
					product.costing = costProduct(product, quantity);
					const saving =
						product.costing.status === "ok" ? offerSaving(product, product.costing) : 0;
					if (saving > 0) product.offerSaving = saving;
				}
			}
			const nutrition =
				chain === "s-kaupat" && includeNutrition
					? await nutritionReport(results, ingredients, storeId, servings, deadline)
					: null;
			const cost = summarizeCosts(results, ingredients, servings, false);
			const pantryCost = summarizeCosts(results, ingredients, servings, true);
			const estimatedCost = await estimateCost(cost, pantryCost, {
				servings,
				chain,
				storeId,
				storeName,
			});

			const summary = {
				chain,
				storeId,
				found: results.filter((r) => r.status === "found").length,
				notFound: results.filter((r) => r.status === "not_found").map((r) => r.english),
				errors: results.filter((r) => r.status === "error").map((r) => r.english),
				...(locations && { locations }),
				...(allergens && {
					allergens,
					allergenWarnings,
					allergenNote:
						"no_match means none of the avoided terms appear in the declared allergens or ingredients; it does not rule out traces or undeclared ingredients, so check the label.",
				}),
				...(results.every((r) => r.status === "not_found") && {
					storeNote:
						"Nothing was found for any ingredient and no lookup failed. This store probably has no online grocery selection (some stores list no products at all): try another store from get_stores rather than retrying.",
				}),
				...((locations?.pending ?? 0) + (allergens?.pending ?? 0) > 0 && {
					note: "Some lookups were still loading; repeat the same call in a minute and they will be returned from cache.",
				}),
			};

			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(
							{
								summary,
								...(cost && { cost }),
								...(pantryCost && { pantryCost }),
								...(nutrition && { nutrition }),
								...(estimatedCost && { estimatedCost }),
								results,
							},
							null,
							2,
						),
					},
				],
			};
		},
	);
}
