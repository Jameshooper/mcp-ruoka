import { recipesOnOffer } from "./offer-match.ts";
import type { ShopOffers } from "./offers.ts";
import type { MealPlan } from "./plan-book.ts";
import type { Recipe } from "./recipe-book.ts";
import type { Protein } from "./schemas.ts";

// Fills the open evenings of a week from the saved recipes, by the household's rules: white meat,
// red meat and fish in the week, red meat at most twice, vegetables every evening.

const REQUIRED: Protein[] = ["white_meat", "red_meat", "fish"];
const MAX_RED_MEAT = 2;
const RECENT_DAYS = 21;
// Dinner recipes only: these are cooked with a meal, or for one season
const NOT_A_WEEK_DINNER = new Set(["side", "sauce", "gravy", "stuffing", "christmas", "joulu"]);
const USUAL_PORTION_EUR = 3.5;

export interface SuggestionRequest {
	// One entry per evening; null is open
	days: Array<{ recipe: string | null; servings: number }>;
	// Suggested before and not wanted now, unless nothing else fits
	avoid?: string[] | undefined;
	budget?: number | undefined;
}

export function isWeekDinner(recipe: Recipe): boolean {
	const tags = recipe.tags.map((t) => t.toLowerCase());
	return (
		tags.includes("dinner") &&
		!tags.some((t) => NOT_A_WEEK_DINNER.has(t)) &&
		recipe.vegetables === true &&
		recipe.protein !== undefined &&
		(recipe.rating ?? 3) > 2
	);
}

export function suggestMenu(
	request: SuggestionRequest,
	recipes: readonly Recipe[],
	plans: readonly MealPlan[],
	shops: ShopOffers[],
	{ now = new Date(), random = Math.random } = {},
): Array<string | null> {
	const byId = new Map(recipes.map((r) => [r.id, r]));
	const menu = request.days.map((day) => (day.recipe ? (byId.get(day.recipe) ?? null) : null));
	const candidates = recipes.filter(isWeekDinner);
	const offers = recipesOnOffer(candidates, now, shops).recipes;
	const bestOffer = Math.max(1, ...Object.values(offers).map((o) => o.score));
	const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
	const recent = new Set(
		plans
			.filter((p) => !p.kind && p.updatedAt > since)
			.flatMap((p) => p.meals.map((m) => m.recipe)),
	);
	const portions = request.days.reduce((sum, d) => sum + d.servings, 0);
	const target = request.budget ? request.budget / portions : USUAL_PORTION_EUR;
	const avoid = new Set(request.avoid);
	const luck = new Map(candidates.map((r) => [r.id, random() * 1.5]));

	const count = (protein: Protein | undefined) =>
		menu.filter((r) => r && r.protein === protein).length;
	const open = request.days.flatMap((day, i) => (day.recipe ? [] : [i]));

	for (const [n, day] of open.entries()) {
		const owed = REQUIRED.filter((protein) => count(protein) === 0);
		const mustOwe = owed.length >= open.length - n;
		const fits = candidates.filter(
			(r) => !menu.includes(r) && !(r.protein === "red_meat" && count("red_meat") >= MAX_RED_MEAT),
		);
		const needed = fits.filter((r) => r.protein && owed.includes(r.protein));
		const pool = mustOwe && needed.length > 0 ? needed : fits;
		const score = (r: Recipe) => {
			const neighbours = [menu[day - 1], menu[day + 1]];
			const price = r.estimatedCost?.perPortion;
			return (
				(r.rating ?? 3) +
				((offers[r.id]?.score ?? 0) / bestOffer) * 2 +
				(luck.get(r.id) ?? 0) -
				(recent.has(r.id) ? 3 : 0) -
				(avoid.has(r.id) ? 4 : 0) -
				(neighbours.some((x) => x?.protein === r.protein) ? 2 : 0) -
				count(r.protein) * 0.7 -
				(price === undefined ? 0.5 : Math.max(0, price - target))
			);
		};
		menu[day] = pool.reduce<Recipe | null>(
			(best, r) => (!best || score(r) > score(best) ? r : best),
			null,
		);
	}
	return menu.map((r) => r?.id ?? null);
}
