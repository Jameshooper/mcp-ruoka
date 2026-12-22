import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { type ImportCounts, mergeById, uniqueId } from "./recipe-book.ts";
import {
	type ImportMode,
	type Ingredient,
	ProteinSchema,
	StoredIngredientSchema,
	StoredNutritionSchema,
} from "./schemas.ts";

const LineSchema = z.object({
	ingredient: z.string(),
	needed: z.string(),
	product: z.string(),
	productId: z.string(),
	url: z.string().nullable(),
	packSize: z.string(),
	packages: z.number(),
	unitPrice: z.string().nullable(),
	cost: z.number(),
	leftover: z.string(),
	leftoverValue: z.number(),
	usedIn: z.array(z.string()),
	// The packs are one exact weighed amount rather than packages to count
	soldByWeight: z.boolean().optional(),
	offer: z
		.object({
			label: z.string(),
			regularPrice: z.number().optional(),
			validUntil: z.string().optional(),
			lowest30DayPrice: z.number().optional(),
			multiBuy: z.object({ quantity: z.number(), price: z.number() }).optional(),
			needsCard: z.string().optional(),
		})
		.optional(),
	offerSaving: z.number().optional(),
	location: z.object({ aisle: z.string().nullable(), floor: z.number().nullable() }).nullish(),
});

const MealSchema = z.object({
	name: z.string(),
	// What the dish is called, as opposed to the slot it fills ("Chicken curry" vs "Wed dinner")
	dish: z.string().optional(),
	// Calendar day (YYYY-MM-DD) the meal is for, so the week's menu can be shown in Home Assistant
	date: z.string().optional(),
	prepMinutes: z.number().optional(),
	cookMinutes: z.number().optional(),
	// The meal's ingredients totalled for its servings, so it can be saved as a recipe later
	ingredients: z.array(StoredIngredientSchema).default([]),
	servings: z.number(),
	recipe: z.string().optional(),
	protein: ProteinSchema.optional(),
	vegetables: z.boolean().optional(),
	nutrition: StoredNutritionSchema.extend({ partial: z.boolean().optional() }).optional(),
	steps: z.array(z.string()).default([]),
	// Pro-rata price of the meal when the plan was priced
	cost: z
		.object({ total: z.number(), perPortion: z.number(), complete: z.boolean().optional() })
		.optional(),
});

const ListSchema = z.object({ total: z.number(), lines: z.array(LineSchema) });

export const PlanSnapshotSchema = z.object({
	// "shopping" is the list for one recipe, which is no menu and has no balance to judge
	kind: z.literal("shopping").optional(),
	store: z.object({
		chain: z.enum(["k-ruoka", "s-kaupat"]),
		storeId: z.string(),
		name: z.string().optional(),
	}),
	budget: z.number().optional(),
	meals: z.array(MealSchema),
	toBuy: ListSchema,
	pantry: ListSchema,
	balance: z.object({
		balanced: z.boolean(),
		issues: z.array(z.string()),
		counts: z.record(z.string(), z.number()),
	}),
	nutrition: z.object({
		average: z.object({ kcalPerPortion: z.number(), proteinPerPortionG: z.number() }).nullable(),
		missing: z.array(z.string()),
	}),
	// Ingredients left out of the totals; plans saved before this existed load with none
	missing: z.array(z.object({ ingredient: z.string(), reason: z.string() })).default([]),
	unquantified: z.array(z.object({ meal: z.string(), ingredient: z.string() })).default([]),
	waste: z.object({ leftoverValue: z.number() }),
	pooling: z.object({ saved: z.number() }),
});

const PlanSchema = PlanSnapshotSchema.extend({
	id: z.string().min(1),
	name: z.string().min(1),
	rating: z.number().int().min(1).max(5).optional(),
	review: z.string().max(2000).optional(),
	createdAt: z.string(),
	updatedAt: z.string(),
	// When its prices were refreshed, if later than updatedAt
	pricedAt: z.string().optional(),
	// Product ids ticked off in the shopping list
	checked: z.array(z.string()).default([]),
});

const BookSchema = z.object({ plans: z.array(PlanSchema) });

export type MealPlan = z.infer<typeof PlanSchema>;
export type PlanSnapshot = z.infer<typeof PlanSnapshotSchema>;

function planFile(): string {
	const dir = process.env.RUOKA_DATA_DIR ?? join(homedir(), ".mcp-ruoka");
	return join(dir, "plans.json");
}

async function readPlans(): Promise<MealPlan[]> {
	let text: string;
	try {
		text = await readFile(planFile(), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	// A corrupt file must fail loudly: treating it as empty would overwrite the saved plans
	return BookSchema.parse(JSON.parse(text)).plans;
}

const changeListeners: Array<() => void> = [];

// Lets the Home Assistant dinner menu follow saves, deletes and imports without this module
// knowing about Home Assistant
export function onPlansChanged(listener: () => void): void {
	changeListeners.push(listener);
}

async function writePlans(plans: MealPlan[]): Promise<void> {
	const file = planFile();
	await mkdir(join(file, ".."), { recursive: true });
	const temp = `${file}.tmp`;
	await writeFile(temp, JSON.stringify({ plans }, null, 2));
	await rename(temp, file);
	// Deferred so a listener that reads the plans waits behind the queue instead of running inside it
	for (const listener of changeListeners) setTimeout(listener, 0);
}

let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task);
	queue = run.catch(() => undefined);
	return run;
}

function matches(plan: MealPlan, idOrName: string): boolean {
	const wanted = idOrName.trim().toLowerCase();
	return plan.id === wanted || plan.name.toLowerCase() === wanted;
}

export function listPlans(): Promise<MealPlan[]> {
	return exclusive(readPlans);
}

export function findPlan(idOrName: string): Promise<MealPlan | undefined> {
	return exclusive(async () => (await readPlans()).find((p) => matches(p, idOrName)));
}

export function savePlan(
	name: string,
	snapshot: PlanSnapshot,
	{ keepTicks = true } = {},
): Promise<{ plan: MealPlan; replaced: boolean }> {
	return exclusive(async () => {
		const plans = await readPlans();
		const id = uniqueId(name, plans);
		const index = plans.findIndex((p) => p.id === id);
		const previous = index >= 0 ? plans[index] : undefined;
		const now = new Date().toISOString();
		const productIds = new Set(
			[...snapshot.toBuy.lines, ...snapshot.pantry.lines].map((l) => l.productId),
		);
		const plan: MealPlan = {
			...snapshot,
			id,
			name,
			// Re-saving a plan (after tweaking it) keeps how it was rated
			...(previous?.rating !== undefined && { rating: previous.rating }),
			...(previous?.review !== undefined && { review: previous.review }),
			createdAt: previous?.createdAt ?? now,
			updatedAt: now,
			// Keep ticks for products that are still on the replaced plan's list
			checked: (keepTicks ? (previous?.checked ?? []) : []).filter((c) => productIds.has(c)),
		};
		if (previous) plans[index] = plan;
		else plans.push(plan);
		await writePlans(plans);
		return { plan, replaced: previous !== undefined };
	});
}

// New prices for the same menu. updatedAt stays: the plan saved last decides which dinner an evening
// has, and refreshing an old plan must not put its dinners back on the menu.
export function refreshPlan(id: string, snapshot: PlanSnapshot): Promise<MealPlan | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => p.id === id);
		const current = plans[index];
		if (!current) return undefined;
		const productIds = new Set(
			[...snapshot.toBuy.lines, ...snapshot.pantry.lines].map((l) => l.productId),
		);
		const updated: MealPlan = {
			...current,
			...snapshot,
			pricedAt: new Date().toISOString(),
			checked: current.checked.filter((c) => productIds.has(c)),
		};
		plans[index] = updated;
		await writePlans(plans);
		return updated;
	});
}

// Buys `product` for an ingredient wherever the plan uses it, under any of its names. Returns those
// names, so the recipes behind the meals can be changed too.
export function setPlanProduct(
	id: string,
	ingredient: string,
	product: NonNullable<Ingredient["product"]>,
): Promise<{ plan: MealPlan; names: string[] } | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => p.id === id);
		const current = plans[index];
		if (!current) return undefined;
		const term = (i: Ingredient) => i.finnish[0]?.trim().toLowerCase();
		const all = current.meals.flatMap((m) => m.ingredients);
		const terms = new Set(all.filter((i) => i.english === ingredient).map(term));
		const names = [...new Set(all.filter((i) => terms.has(term(i))).map((i) => i.english))];
		if (names.length === 0) return undefined;
		const plan: MealPlan = {
			...current,
			meals: current.meals.map((meal) => ({
				...meal,
				ingredients: meal.ingredients.map((i) => (terms.has(term(i)) ? { ...i, product } : i)),
			})),
		};
		plans[index] = plan;
		await writePlans(plans);
		return { plan, names };
	});
}

// A null rating clears it; the review is replaced only when one is given
export function ratePlan(
	idOrName: string,
	rating: number | null,
	review?: string,
): Promise<MealPlan | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => matches(p, idOrName));
		const current = plans[index];
		if (!current) return undefined;
		const { rating: _rating, review: previousReview, ...rest } = current;
		const nextReview = review ?? previousReview;
		const updated: MealPlan = {
			...rest,
			...(rating !== null && { rating }),
			...(nextReview !== undefined && nextReview !== "" && { review: nextReview }),
		};
		plans[index] = updated;
		await writePlans(plans);
		return updated;
	});
}

// Points a meal at the recipe it was saved as, so the plan can link to it
export function linkMealRecipe(
	idOrName: string,
	mealIndex: number,
	recipeId: string,
): Promise<MealPlan | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => matches(p, idOrName));
		const current = plans[index];
		const meal = current?.meals[mealIndex];
		if (!current || !meal) return undefined;
		const updated: MealPlan = {
			...current,
			meals: current.meals.map((m, i) => (i === mealIndex ? { ...m, recipe: recipeId } : m)),
		};
		plans[index] = updated;
		await writePlans(plans);
		return updated;
	});
}

export function setChecked(idOrName: string, checked: string[]): Promise<MealPlan | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => matches(p, idOrName));
		const current = plans[index];
		if (!current) return undefined;
		const productIds = new Set(
			[...current.toBuy.lines, ...current.pantry.lines].map((l) => l.productId),
		);
		const updated = { ...current, checked: [...new Set(checked)].filter((c) => productIds.has(c)) };
		plans[index] = updated;
		await writePlans(plans);
		return updated;
	});
}

export function deletePlan(idOrName: string): Promise<MealPlan | undefined> {
	return exclusive(async () => {
		const plans = await readPlans();
		const index = plans.findIndex((p) => matches(p, idOrName));
		const removed = plans[index];
		if (!removed) return undefined;
		plans.splice(index, 1);
		await writePlans(plans);
		return removed;
	});
}

export function parsePlanBook(text: string): MealPlan[] {
	return BookSchema.parse(JSON.parse(text)).plans;
}

export function importPlans(incoming: MealPlan[], mode: ImportMode): Promise<ImportCounts> {
	return exclusive(async () => {
		const current = mode === "replace" ? [] : await readPlans();
		const { items, counts } = mergeById(current, incoming, mode);
		await writePlans(items);
		return counts;
	});
}

export function previewPlans(incoming: MealPlan[]): Promise<{ total: number; existing: number }> {
	return exclusive(async () => {
		const ids = new Set((await readPlans()).map((p) => p.id));
		return { total: incoming.length, existing: incoming.filter((p) => ids.has(p.id)).length };
	});
}
