import type { MealPlan } from "./plan-book.ts";

// Which dinner falls on which evening, read from the saved meal plans. The dinner-menu sensor, the
// cookbook's "This week" page and the Kindle's Cook button all use it.

const DAYS = 7;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// "Wed 21 Oct dinner" (the family plan's slots), "21 October"
const DAY_MONTH_RE =
	/\b(\d{1,2})\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:\s+(\d{4}))?/i;
// "21.10." or "21/10", the Finnish and British numeric forms
const NUMERIC_RE = /\b(\d{1,2})[./](\d{1,2})\.?(?:[./](\d{4}))?(?!\d)/;
const OTHER_MEALS_RE = /\b(breakfast|brunch|lunch|snack|aamiainen|lounas)\b/i;

export interface MenuDay {
	date: string;
	label: string;
	dish: string | null;
	recipe: string | null;
	plan: string | null;
	// The meal's protein tag from the plan (fish, white_meat, red_meat, vegetarian, other)
	protein: string | null;
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

export function localIsoDate(d: Date): string {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function validDate(year: number, month: number, day: number): Date | null {
	const d = new Date(year, month - 1, day);
	return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day ? d : null;
}

// A slot name carries no year, so take the year that puts the date closest to when the plan was
// made: a plan saved on 28 December for "Fri 2 Jan" means the coming January
function closestYear(month: number, day: number, reference: Date): Date | null {
	let best: Date | null = null;
	for (const year of [
		reference.getFullYear() - 1,
		reference.getFullYear(),
		reference.getFullYear() + 1,
	]) {
		const d = validDate(year, month, day);
		if (!d) continue;
		if (
			!best ||
			Math.abs(d.getTime() - reference.getTime()) < Math.abs(best.getTime() - reference.getTime())
		) {
			best = d;
		}
	}
	return best;
}

// The meal's calendar day: its `date` when the plan was saved with one, otherwise read from the
// slot name. Names with only a weekday ("Mon dinner") are ambiguous, so they get no date.
export function mealDate(
	meal: { name: string; date?: string },
	planCreatedAt: string,
): string | null {
	const reference = new Date(planCreatedAt);
	if (meal.date) {
		const m = ISO_DATE_RE.exec(meal.date);
		const d = m && validDate(Number(m[1]), Number(m[2]), Number(m[3]));
		if (d) return localIsoDate(d);
	}
	const named = DAY_MONTH_RE.exec(meal.name);
	if (named) {
		const day = Number(named[1]);
		const month = MONTHS.indexOf((named[2] ?? "").toLowerCase()) + 1;
		const d = named[3]
			? validDate(Number(named[3]), month, day)
			: closestYear(month, day, reference);
		return d ? localIsoDate(d) : null;
	}
	const numeric = NUMERIC_RE.exec(meal.name);
	if (numeric) {
		const day = Number(numeric[1]);
		const month = Number(numeric[2]);
		const d = numeric[3]
			? validDate(Number(numeric[3]), month, day)
			: closestYear(month, day, reference);
		return d ? localIsoDate(d) : null;
	}
	return null;
}

export function dayLabel(d: Date): string {
	return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]?.replace(/^./, (c) => c.toUpperCase())}`;
}

export interface PlannedDinner {
	meal: MealPlan["meals"][number];
	plan: MealPlan;
}

// Each evening's dinner across the saved plans. When two plans cover the same evening, the one
// saved last wins, since re-planning a week is how a menu gets changed.
export function dinnersByDate(plans: MealPlan[]): Map<string, PlannedDinner> {
	const byDate = new Map<string, PlannedDinner>();
	for (const plan of plans) {
		if (plan.kind) continue;
		for (const meal of plan.meals) {
			if (OTHER_MEALS_RE.test(meal.name)) continue;
			const date = mealDate(meal, plan.createdAt);
			if (!date) continue;
			const current = byDate.get(date);
			if (current && current.plan.updatedAt > plan.updatedAt) continue;
			byDate.set(date, { meal, plan });
		}
	}
	return byDate;
}

// Today and the next six days
export function buildMenu(plans: MealPlan[], today: Date, days = DAYS): MenuDay[] {
	const byDate = dinnersByDate(plans);
	return Array.from({ length: days }, (_, i) => {
		const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
		const date = localIsoDate(d);
		const found = byDate.get(date);
		return {
			date,
			label: dayLabel(d),
			dish: found ? (found.meal.dish ?? found.meal.name) : null,
			recipe: found?.meal.recipe ?? null,
			plan: found?.plan.name ?? null,
			protein: found?.meal.protein ?? null,
		};
	});
}
