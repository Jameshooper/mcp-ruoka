import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { PictureIdSchema, readPicture, removeUnusedPictures, storePicture } from "./pictures.ts";
import {
	type EstimatedCost,
	EstimatedCostSchema,
	type ImportMode,
	type Ingredient,
	IngredientSchema,
	NutritionSchema,
	ProteinSchema,
	StoredIngredientSchema,
	StoredNutritionSchema,
} from "./schemas.ts";
import { SousVideSchema } from "./sous-vide.ts";

export const RecipeInputSchema = z.object({
	name: z.string().min(1).max(120),
	servings: z.number().int().positive().max(100),
	ingredients: z.array(IngredientSchema).min(1).max(40),
	steps: z
		.array(z.string().min(1).max(2000))
		.min(1)
		.max(40)
		.describe(
			"The method as ordered steps (required: a saved recipe without its method is not usable)",
		),
	tags: z.array(z.string().min(1).max(40)).max(10).default([]),
	prepMinutes: z
		.number()
		.int()
		.min(0)
		.max(1440)
		.optional()
		.describe("Hands-on preparation time in minutes (chopping, mixing)"),
	cookMinutes: z
		.number()
		.int()
		.min(0)
		.max(1440)
		.optional()
		.describe("Cooking time in minutes (hob, oven or pressure cooker, including waiting)"),
	protein: ProteinSchema.optional(),
	vegetables: z
		.boolean()
		.optional()
		.describe("True when the meal includes vegetables or a salad (in the dish or as a side)"),
	nutrition: NutritionSchema.optional(),
	estimatedCost: EstimatedCostSchema.optional(),
	sousVide: SousVideSchema.optional(),
	notes: z.string().max(2000).optional(),
});

const RecipeSchema = RecipeInputSchema.extend({
	id: z.string().min(1),
	ingredients: z.array(StoredIngredientSchema).min(1).max(40),
	// Recipes saved before the method was required may have none
	steps: z.array(z.string().min(1)).max(40).default([]),
	nutrition: StoredNutritionSchema.optional(),
	rating: z.number().int().min(1).max(5).optional(),
	review: z.string().max(2000).optional(),
	// The dish's picture (pictures.ts). A bad value costs the picture, never the whole book
	picture: PictureIdSchema.optional().catch(undefined),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const BookSchema = z.object({ recipes: z.array(RecipeSchema) });

export type Recipe = z.infer<typeof RecipeSchema>;
export type RecipeInput = z.infer<typeof RecipeInputSchema>;

// The directory must survive restarts (the Home Assistant app points it at /data)
function bookFile(): string {
	const dir = process.env.RUOKA_DATA_DIR ?? join(homedir(), ".mcp-ruoka");
	return join(dir, "recipes.json");
}

export function slugify(name: string): string {
	const slug = name
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "recipe";
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Different names can slugify alike ("Chicken curry" / "Chicken Curry!", or any all-Cyrillic name
// becoming "recipe"), so a taken id gets a number instead of replacing someone else's item
export function uniqueId(name: string, items: Array<{ id: string; name: string }>): string {
	const sameNamed = items.find((item) => sameName(item.name, name));
	if (sameNamed) return sameNamed.id;
	const base = slugify(name);
	const taken = new Set(items.map((item) => item.id));
	let id = base;
	for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
	return id;
}

async function readBook(): Promise<Recipe[]> {
	let text: string;
	try {
		text = await readFile(bookFile(), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	// A corrupt file must fail loudly: treating it as empty would overwrite the user's recipes
	return BookSchema.parse(JSON.parse(text)).recipes;
}

async function tidyPictures(recipes: Recipe[]): Promise<void> {
	await removeUnusedPictures(new Set(recipes.flatMap((r) => r.picture ?? [])));
}

async function writeBook(recipes: Recipe[]): Promise<void> {
	const file = bookFile();
	await mkdir(join(file, ".."), { recursive: true });
	const temp = `${file}.tmp`;
	await writeFile(temp, JSON.stringify({ recipes }, null, 2));
	await rename(temp, file);
}

// Read-modify-write cycles run one at a time so concurrent saves cannot lose each other
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task);
	queue = run.catch(() => undefined);
	return run;
}

export function listRecipes(): Promise<Recipe[]> {
	return exclusive(readBook);
}

export function findRecipe(idOrName: string): Promise<Recipe | undefined> {
	const wanted = idOrName.trim().toLowerCase();
	return exclusive(async () =>
		(await readBook()).find((r) => r.id === wanted || r.name.toLowerCase() === wanted),
	);
}

export function saveRecipe(
	input: RecipeInput,
	newPicture?: Uint8Array,
): Promise<{ recipe: Recipe; replaced: boolean }> {
	return exclusive(async () => {
		const recipes = await readBook();
		const id = uniqueId(input.name, recipes);
		const now = new Date().toISOString();
		const index = recipes.findIndex((r) => r.id === id);
		const previous = index >= 0 ? recipes[index] : undefined;
		const picture = newPicture ? await storePicture(newPicture) : previous?.picture;
		// Re-saving a recipe (e.g. after tweaking it) must not wipe its picture or how the household
		// rated it
		const recipe: Recipe = {
			...input,
			id,
			...(previous?.rating !== undefined && { rating: previous.rating }),
			...(previous?.review !== undefined && { review: previous.review }),
			...(picture !== undefined && { picture }),
			createdAt: previous?.createdAt ?? now,
			updatedAt: now,
		};
		if (previous) recipes[index] = recipe;
		else recipes.push(recipe);
		await writeBook(recipes);
		if (newPicture) await tidyPictures(recipes);
		return { recipe, replaced: previous !== undefined };
	});
}

// Null takes the picture away. Like a price, a picture does not count as an edit of the recipe.
export function setRecipePicture(
	id: string,
	bytes: Uint8Array | null,
): Promise<Recipe | undefined> {
	return exclusive(async () => {
		const recipes = await readBook();
		const index = recipes.findIndex((r) => r.id === id);
		const current = recipes[index];
		if (!current) return undefined;
		const { picture: _picture, ...rest } = current;
		const updated: Recipe = bytes ? { ...rest, picture: await storePicture(bytes) } : rest;
		recipes[index] = updated;
		await writeBook(recipes);
		await tidyPictures(recipes);
		return updated;
	});
}

// A null rating clears it; the review is replaced only when one is given
export function rateRecipe(
	idOrName: string,
	rating: number | null,
	review?: string,
): Promise<Recipe | undefined> {
	const wanted = idOrName.trim().toLowerCase();
	return exclusive(async () => {
		const recipes = await readBook();
		const index = recipes.findIndex((r) => r.id === wanted || r.name.toLowerCase() === wanted);
		const current = recipes[index];
		if (!current) return undefined;
		const { rating: _rating, review: previousReview, ...rest } = current;
		const nextReview = review ?? previousReview;
		const updated: Recipe = {
			...rest,
			...(rating !== null && { rating }),
			...(nextReview !== undefined && nextReview !== "" && { review: nextReview }),
		};
		recipes[index] = updated;
		await writeBook(recipes);
		return updated;
	});
}

// A new price does not count as an edit, and is dropped when the recipe changed while it was looked up
export function setRecipePrice(
	{ id, updatedAt }: Pick<Recipe, "id" | "updatedAt">,
	estimatedCost: EstimatedCost,
): Promise<boolean> {
	return exclusive(async () => {
		const recipes = await readBook();
		const index = recipes.findIndex((r) => r.id === id && r.updatedAt === updatedAt);
		const current = recipes[index];
		if (!current) return false;
		recipes[index] = { ...current, estimatedCost };
		await writeBook(recipes);
		return true;
	});
}

export interface IngredientChange {
	ingredient: string;
	recipes?: string[] | undefined;
	english?: string | undefined;
	finnish?: string[] | undefined;
	quantity?: Ingredient["quantity"];
	pantry?: boolean | undefined;
	product?: Ingredient["product"];
}

// A change that matches no recipe comes back with an empty list
export function changeIngredients(
	changes: readonly IngredientChange[],
): Promise<Array<{ ingredient: string; recipes: string[] }>> {
	return exclusive(async () => {
		const recipes = await readBook();
		const now = new Date().toISOString();
		const outcome = changes.map(({ ingredient, recipes: only, ...change }) => {
			const changed: string[] = [];
			for (const [index, recipe] of recipes.entries()) {
				if (only && !only.includes(recipe.id)) continue;
				if (!recipe.ingredients.some((i) => sameName(i.english, ingredient))) continue;
				recipes[index] = {
					...recipe,
					ingredients: recipe.ingredients.map(({ product, ...i }) =>
						sameName(i.english, ingredient)
							? {
									...i,
									// New search terms are for another product than the one picked before
									...(change.product
										? { product: change.product }
										: product && !change.finnish && { product }),
									...(change.english && { english: change.english }),
									...(change.finnish && { finnish: change.finnish }),
									...(change.quantity && { quantity: change.quantity }),
									...(change.pantry !== undefined && { pantry: change.pantry }),
								}
							: { ...i, ...(product && { product }) },
					),
					updatedAt: now,
				};
				changed.push(recipe.id);
			}
			return { ingredient, recipes: changed };
		});
		if (outcome.some((o) => o.recipes.length > 0)) await writeBook(recipes);
		return outcome;
	});
}

export function deleteRecipe(idOrName: string): Promise<Recipe | undefined> {
	const wanted = idOrName.trim().toLowerCase();
	return exclusive(async () => {
		const recipes = await readBook();
		const index = recipes.findIndex((r) => r.id === wanted || r.name.toLowerCase() === wanted);
		const removed = recipes[index];
		if (!removed) return undefined;
		recipes.splice(index, 1);
		await writeBook(recipes);
		await tidyPictures(recipes);
		return removed;
	});
}

export function scaleRecipe(recipe: Recipe, servings: number): Recipe {
	const factor = servings / recipe.servings;
	return {
		...recipe,
		servings,
		ingredients: recipe.ingredients.map((ingredient) => {
			const { quantity } = ingredient;
			if (!quantity) return ingredient;
			return {
				...ingredient,
				quantity: { ...quantity, amount: Math.round(quantity.amount * factor * 100) / 100 },
			};
		}),
	};
}

export function parseRecipeBook(text: string): Recipe[] {
	return BookSchema.parse(JSON.parse(text)).recipes;
}

export interface ImportCounts {
	added: number;
	updated: number;
	skipped: number;
}

// Items match by id. "add" keeps what is already there, "update" lets the file win on a match,
// "replace" starts from an empty book.
export function mergeById<T extends { id: string }>(
	current: T[],
	incoming: T[],
	mode: ImportMode,
): { items: T[]; counts: ImportCounts } {
	const byId = new Map((mode === "replace" ? [] : current).map((item) => [item.id, item]));
	const counts: ImportCounts = { added: 0, updated: 0, skipped: 0 };
	for (const item of incoming) {
		if (!byId.has(item.id)) {
			byId.set(item.id, item);
			counts.added++;
		} else if (mode === "update") {
			byId.set(item.id, item);
			counts.updated++;
		} else {
			counts.skipped++;
		}
	}
	return { items: [...byId.values()], counts };
}

export function importRecipes(
	incoming: Recipe[],
	mode: ImportMode,
	pictures: ReadonlyMap<string, Uint8Array> = new Map(),
): Promise<ImportCounts> {
	return exclusive(async () => {
		for (const bytes of pictures.values()) await storePicture(bytes);
		const current = mode === "replace" ? [] : await readBook();
		const { items, counts } = mergeById(current, incoming, mode);
		// A backup from which a picture was left out must not leave a recipe pointing at nothing
		const complete: Recipe[] = [];
		for (const { picture, ...item } of items) {
			complete.push(picture && (await readPicture(picture)) ? { ...item, picture } : item);
		}
		await writeBook(complete);
		await tidyPictures(complete);
		return counts;
	});
}

// How many of the incoming recipes are new, without changing anything
export function previewRecipes(incoming: Recipe[]): Promise<{ total: number; existing: number }> {
	return exclusive(async () => {
		const ids = new Set((await readBook()).map((r) => r.id));
		return { total: incoming.length, existing: incoming.filter((r) => ids.has(r.id)).length };
	});
}
