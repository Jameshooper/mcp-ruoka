import { AVOIDED_ALLERGENS, AVOIDED_BRANDS } from "./household.ts";
import { logger } from "./logger.ts";
import { findPlan, type MealPlan, type PlanSnapshot, refreshPlan, savePlan } from "./plan-book.ts";
import { findRecipe } from "./recipe-book.ts";
import { buildPlan, type Meal, type ResolvedMeal, resolveMeal } from "./tools/meal-plan.ts";

// Shopping lists and meal plans priced by the app itself. A week takes longer than a page may wait
// for an answer, so the work runs here and the page asks how it is going.

// No caller is waiting, so every label and aisle can be looked up
const JOB_BUDGET_MS = 10 * 60_000;

export interface PlanJob {
	status: "running" | "done" | "error";
	plan?: string;
	error?: string;
}

let job: PlanJob | null = null;
export const planJob = (): PlanJob | null => job;

// What the person asked for cannot be done, as opposed to something breaking
export class PlanRequestError extends Error {}

type NamedMeal = ResolvedMeal & { name: string };

async function resolveAll(meals: Meal[]): Promise<NamedMeal[]> {
	return Promise.all(
		meals.map(async (meal) => {
			const content = await resolveMeal(meal);
			if (typeof content === "string") throw new PlanRequestError(content);
			return { name: meal.name, ...content };
		}),
	);
}

function defaultStore(): MealPlan["store"] {
	const storeId = process.env.RUOKA_DEFAULT_STORE_ID;
	if (!storeId) throw new PlanRequestError("No default store is set");
	const name = process.env.RUOKA_DEFAULT_STORE_NAME;
	return { chain: "s-kaupat", storeId, ...(name && { name }) };
}

async function price(
	meals: NamedMeal[],
	store: MealPlan["store"],
	budget: number | undefined,
): Promise<PlanSnapshot> {
	const { snapshot, blocked } = await buildPlan(meals, {
		chain: store.chain,
		storeId: store.storeId,
		storeName: store.name,
		budget,
		preference: "cheapest",
		avoidAllergens: AVOIDED_ALLERGENS,
		avoidBrands: AVOIDED_BRANDS,
		includeLocation: true,
		requireProteins: ["white_meat", "red_meat", "fish"],
		maxRedMeatMeals: 2,
		deadline: Date.now() + JOB_BUDGET_MS,
	});
	if (blocked) throw new Error(`${blocked} Try again in a few minutes.`);
	return snapshot;
}

// False when another list is being made
function start(work: () => Promise<string>): boolean {
	if (job?.status === "running") return false;
	job = { status: "running" };
	work()
		.then((plan) => {
			job = { status: "done", plan };
		})
		.catch((err) => {
			logger.warn({ err }, "Could not make the shopping list");
			job = { status: "error", error: err instanceof Error ? err.message : String(err) };
		});
	return true;
}

export async function startShoppingList(recipeId: string, servings: number): Promise<boolean> {
	const recipe = await findRecipe(recipeId);
	if (!recipe) throw new PlanRequestError("Recipe not found");
	const store = defaultStore();
	const meals = await resolveAll([{ name: recipe.name, recipe: recipe.id, servings }]);
	return start(async () => {
		const snapshot = await price(meals, store, undefined);
		const { plan } = await savePlan(
			`Shopping: ${recipe.name}`,
			{ ...snapshot, kind: "shopping" },
			// Ticks from the last time this was cooked say nothing about this trip
			{ keepTicks: false },
		);
		return plan.id;
	});
}

export async function startMealPlan(
	name: string,
	meals: Meal[],
	budget: number | undefined,
): Promise<boolean> {
	const store = defaultStore();
	const resolved = await resolveAll(meals);
	return start(async () => (await savePlan(name, await price(resolved, store, budget))).plan.id);
}

// Meals follow their recipe as it is now, so a product changed there is bought here too
async function currentMeal(meal: MealPlan["meals"][number]): Promise<NamedMeal> {
	const { cost: _cost, recipe, date, dish, nutrition, ...rest } = meal;
	const { protein, vegetables, prepMinutes, cookMinutes } = rest;
	if (recipe && (await findRecipe(recipe))) {
		const content = await resolveMeal({
			name: meal.name,
			servings: meal.servings,
			recipe,
			...(date && { date }),
			...(dish && { dish }),
			...(protein && { protein }),
			...(vegetables !== undefined && { vegetables }),
		});
		if (typeof content !== "string") return { name: meal.name, ...content };
	}
	return {
		name: meal.name,
		servings: meal.servings,
		ingredients: meal.ingredients,
		steps: meal.steps,
		...(date && { date }),
		...(dish && { dish }),
		...(protein && { protein }),
		...(vegetables !== undefined && { vegetables }),
		...(prepMinutes !== undefined && { prepMinutes }),
		...(cookMinutes !== undefined && { cookMinutes }),
		...(recipe && { recipeId: recipe }),
		...(nutrition && {
			nutrition: {
				kcal: nutrition.kcal,
				proteinG: nutrition.proteinG,
				...(nutrition.carbsG !== undefined && { carbsG: nutrition.carbsG }),
				...(nutrition.fatG !== undefined && { fatG: nutrition.fatG }),
				...(nutrition.source && { source: nutrition.source }),
				...(nutrition.partial && { partial: true }),
			},
		}),
	};
}

export async function startPlanRefresh(planId: string): Promise<boolean> {
	const plan = await findPlan(planId);
	if (!plan) throw new PlanRequestError("Plan not found");
	if (plan.meals.every((meal) => meal.ingredients.length === 0 && !meal.recipe)) {
		throw new PlanRequestError("This plan was saved without its ingredients");
	}
	return start(async () => {
		const meals = await Promise.all(plan.meals.map(currentMeal));
		const updated = await refreshPlan(plan.id, await price(meals, plan.store, plan.budget));
		if (!updated) throw new Error("The plan was deleted meanwhile");
		return updated.id;
	});
}
