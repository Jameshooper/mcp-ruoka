import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod/v4";
import type { RecipeInput } from "./recipe-book.ts";
import type { Ingredient } from "./schemas.ts";
import { launchTestBrowser } from "./test-browser.ts";

// The recipe screens as you use them: a real browser against the real UI server and data files,
// with each test starting from its own freshly seeded data folder.

const browser = await launchTestBrowser();
let dir = "";
let server: ReturnType<typeof Bun.serve> | null = null;
let page: Page | null = null;
let base = "";

const recipe = (
	name: string,
	extra: Partial<RecipeInput>,
	ingredients: Ingredient[] = [
		{ english: "rice", finnish: ["riisi"], quantity: { amount: 400, unit: "g" } },
	],
): RecipeInput => ({ name, servings: 4, steps: ["Cook it"], tags: [], ingredients, ...extra });

const line = (productId: string, product: string, aisle: string, cost: number) => ({
	ingredient: product.toLowerCase(),
	needed: "200 g",
	product,
	productId,
	url: null,
	packSize: "1 kg",
	packages: 1,
	unitPrice: "2,00 €/kg",
	cost,
	leftover: "800 g",
	leftoverValue: 1,
	usedIn: ["Mon: 200 g"],
	location: { aisle, floor: 1 },
});

async function seed(): Promise<void> {
	const { saveRecipe, rateRecipe } = await import("./recipe-book.ts");
	const { savePlan } = await import("./plan-book.ts");
	await saveRecipe(
		recipe(
			"Kanacurry",
			{ protein: "white_meat", tags: ["dinner"], prepMinutes: 10, cookMinutes: 30 },
			[{ english: "chicken", finnish: ["broileri"], quantity: { amount: 400, unit: "g" } }],
		),
	);
	await rateRecipe("kanacurry", 5);
	await saveRecipe(
		recipe("Lohikeitto", { protein: "fish", tags: ["soup"], prepMinutes: 15, cookMinutes: 20 }, [
			{ english: "salmon", finnish: ["lohi"], quantity: { amount: 300, unit: "g" } },
		]),
	);
	await rateRecipe("lohikeitto", 3);
	await saveRecipe(
		recipe("Linssipata", {
			protein: "vegetarian",
			tags: ["dinner", "vegan"],
			prepMinutes: 5,
			cookMinutes: 60,
		}),
	);
	await savePlan("Family plan 4-12 Nov", {
		store: { chain: "s-kaupat", storeId: "613756972", name: "Prisma Linnainmaa" },
		budget: 30,
		meals: [
			{
				name: "Wed dinner",
				dish: "Rice bowl",
				servings: 5,
				steps: ["Cook rice", "Serve"],
				cost: { total: 4, perPortion: 0.8, complete: true },
				protein: "vegetarian",
				vegetables: true,
				ingredients: [
					{ english: "rice", finnish: ["riisi"], quantity: { amount: 500, unit: "g" } },
				],
			},
		],
		toBuy: {
			total: 5,
			lines: [line("211", "Rice 1 kg", "45", 2.5), line("311", "Carrots 1 kg", "12", 2.5)],
		},
		pantry: { total: 1, lines: [line("411", "Salt 1 kg", "60", 1)] },
		balance: { balanced: true, issues: [], counts: { vegetarian: 1 } },
		nutrition: { average: null, missing: ["Wed dinner"] },
		missing: [],
		unquantified: [],
		waste: { leftoverValue: 1 },
		pooling: { saved: 0 },
	});
}

const apiJson = async (path: string): Promise<unknown> => (await fetch(`${base}${path}`)).json();

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ruoka-flows-"));
	process.env.RUOKA_DATA_DIR = dir;
	process.env.RUOKA_DEFAULT_STORE_ID = "613756972";
	process.env.RUOKA_DEFAULT_STORE_NAME = "Prisma Linnainmaa";
	process.env.RUOKA_CLAUDE_NOTE = "Always pass avoidAllergens for cashew.";
	await seed();
	if (!server) {
		const { createIngressFetch } = await import("./ui-server.ts");
		const handle = createIngressFetch(true);
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			development: false,
			fetch: (req, srv) => handle(req, srv.requestIP(req)?.address),
		});
		base = `http://127.0.0.1:${server.port}/`;
	}
	if (browser) {
		page = await browser.newPage({ acceptDownloads: true });
		// Nothing on these screens may reach the internet; the Claude buttons are only read
		await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
		await page.goto(base);
		await page.waitForSelector("#grid .card");
	}
});

afterEach(async () => {
	await page?.close();
	page = null;
	await rm(dir, { recursive: true, force: true });
	for (const key of ["RUOKA_DEFAULT_STORE_ID", "RUOKA_DEFAULT_STORE_NAME", "RUOKA_CLAUDE_NOTE"]) {
		delete process.env[key];
	}
});

afterAll(async () => {
	server?.stop(true);
	await browser?.close();
});

function current(): Page {
	if (!page) throw new Error("no page");
	return page;
}

const cardNames = async () =>
	current().$$eval("#grid .card h2", (els) => els.map((e) => e.textContent ?? ""));
const decodedHref = async (selector: string) =>
	decodeURIComponent(
		new URL((await current().getAttribute(selector, "href")) ?? "").searchParams.get("q") ?? "",
	);

const browserTest = test.skipIf(!browser);
const TIMEOUT = 30_000;

browserTest(
	"the recipe list searches, filters and sorts",
	async () => {
		const p = current();
		expect(await cardNames()).toEqual(["Kanacurry", "Lohikeitto", "Linssipata"]);
		expect(await p.textContent("#subtitle")).toBe("3 recipes");

		await p.fill("#search", "salmon");
		expect(await cardNames()).toEqual(["Lohikeitto"]);
		await p.fill("#search", "broileri dinner");
		expect(await cardNames()).toEqual(["Kanacurry"]);
		await p.fill("#search", "nothing like this");
		expect(await cardNames()).toEqual([]);
		expect(await p.textContent("#empty")).toBe("No recipes match.");
		await p.fill("#search", "");

		await p.selectOption("#tag", "vegan");
		expect(await cardNames()).toEqual(["Linssipata"]);
		await p.selectOption("#tag", "");
		await p.selectOption("#protein", "fish");
		expect(await cardNames()).toEqual(["Lohikeitto"]);
		await p.selectOption("#protein", "");

		await p.selectOption("#sort", "name");
		expect(await cardNames()).toEqual(["Kanacurry", "Linssipata", "Lohikeitto"]);
		await p.selectOption("#sort", "quick");
		expect(await cardNames()).toEqual(["Lohikeitto", "Kanacurry", "Linssipata"]);
	},
	TIMEOUT,
);

browserTest(
	"a recipe scales with the servings stepper, and its rating and review are saved",
	async () => {
		const p = current();
		await p.click("#grid .card:has-text('Kanacurry')");
		await p.waitForSelector("#detail-view:not(.hidden)");
		const quantity = () => p.textContent("#detail-view .ing .qty");
		expect(await quantity()).toBe("400 g");

		await p.click("button[aria-label='More servings']");
		expect(await quantity()).toBe("500 g");
		await p.fill("#detail-view input[aria-label='Servings']", "8");
		expect(await quantity()).toBe("800 g");
		await p.click("button[aria-label='Fewer servings']");
		expect(await quantity()).toBe("700 g");

		await p.click("#detail-view .stars button[title='4 stars']");
		await p.waitForSelector("#detail-view .meta:text('Saved')");
		await p.fill("#detail-view textarea", "Needs more chilli");
		// the review button must keep the rating just chosen, not the one the screen opened with
		await p.click("text=Save review");
		await p.waitForTimeout(200);
		expect(await apiJson("api/recipes/kanacurry")).toMatchObject({
			rating: 4,
			review: "Needs more chilli",
		});

		// clicking the current rating again clears it
		await p.click("#detail-view .stars button[title='4 stars']");
		await p.waitForTimeout(200);
		expect(await apiJson("api/recipes/kanacurry")).not.toHaveProperty("rating");
	},
	TIMEOUT,
);

browserTest(
	"deleting a recipe asks first, and only a yes removes it",
	async () => {
		const p = current();
		await p.click("#grid .card:has-text('Lohikeitto')");
		await p.waitForSelector("#detail-view:not(.hidden)");

		p.once("dialog", (dialog) => dialog.dismiss());
		await p.click("text=Delete recipe");
		await p.waitForTimeout(200);
		expect((await fetch(`${base}api/recipes/lohikeitto`)).status).toBe(200);

		const asked: string[] = [];
		p.once("dialog", (dialog) => {
			asked.push(dialog.message());
			void dialog.accept();
		});
		await p.click("text=Delete recipe");
		await p.waitForSelector("#list-view:not(.hidden)");
		expect(asked[0]).toContain('Delete "Lohikeitto"?');
		expect(await cardNames()).toEqual(["Kanacurry", "Linssipata"]);
		expect((await fetch(`${base}api/recipes/lohikeitto`)).status).toBe(404);
	},
	TIMEOUT,
);

browserTest(
	"a recipe opens with Enter, and white text on its header is readable",
	async () => {
		const p = current();
		await p.focus("#grid .card");
		await p.keyboard.press("Enter");
		await p.waitForSelector("#detail-view:not(.hidden) .hero");
		const worst = await p.evaluate(`(() => {
			const lum = (c) => { const v = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
			const hero = document.querySelector("#detail-view .hero");
			return Math.min(...["tone-red", "tone-orange", "tone-blue", "tone-green", "tone-purple", "tone-plan"].flatMap((tone) => {
				hero.className = "hero " + tone;
				const colours = getComputedStyle(hero).backgroundImage.match(/color\\(srgb [^)]+\\)/g);
				return colours.map((c) => 1.05 / (lum(c.match(/[\\d.]+/g).slice(0, 3).map(Number)) + 0.05));
			}));
		})()`);
		expect(worst).toBeGreaterThanOrEqual(4.5);
	},
	TIMEOUT,
);

browserTest(
	"a plan's shopping list is grouped by aisle and ticks survive a reload",
	async () => {
		const p = current();
		await p.click("#tab-plans");
		await p.waitForSelector("#plan-grid .card");
		expect(await p.textContent("#plan-grid .card")).toContain("Within budget");
		await p.click("#plan-grid .card");
		await p.waitForSelector("#plan-detail-view:not(.hidden)");

		// lowest aisle first
		const aisles = await p.$$eval("#plan-detail-view .aisle", (els) =>
			els.map((e) => e.textContent),
		);
		expect(aisles).toEqual(["Aisle 12", "Aisle 45", "Aisle 60"]);
		expect(await p.textContent("#plan-detail-view")).toContain("0 of 3 ticked");

		// The meals come first; the shopping list is one tap away
		expect(await p.isVisible("#plan-detail-view label.line:has-text('Rice 1 kg')")).toBe(false);
		await p.click("#plan-detail-view .views button:has-text('Shopping list')");
		await p.check("#plan-detail-view label.line:has-text('Rice 1 kg') input");
		expect(await p.textContent("#plan-detail-view")).toContain("1 of 3 ticked");
		await p.waitForTimeout(200);
		expect(await apiJson("api/plans/family-plan-4-12-nov")).toMatchObject({ checked: ["211"] });

		await p.reload();
		await p.click("#tab-plans");
		await p.click("#plan-grid .card");
		// Half-way through the shopping, the plan opens on the list
		expect(await p.isVisible("#plan-detail-view label.line:has-text('Rice 1 kg')")).toBe(true);
		expect(await p.isChecked("#plan-detail-view label.line:has-text('Rice 1 kg') input")).toBe(
			true,
		);
		expect(await p.isChecked("#plan-detail-view label.line:has-text('Carrots 1 kg') input")).toBe(
			false,
		);

		await p.uncheck("#plan-detail-view label.line:has-text('Rice 1 kg') input");
		await p.waitForTimeout(200);
		expect(await apiJson("api/plans/family-plan-4-12-nov")).toMatchObject({ checked: [] });
	},
	TIMEOUT,
);

browserTest(
	"a plan meal can be saved to the recipes, and then links to it",
	async () => {
		const p = current();
		await p.click("#tab-plans");
		await p.click("#plan-grid .card");
		await p.waitForSelector("#plan-detail-view:not(.hidden)");

		const messages: string[] = [];
		p.on("dialog", (dialog) => {
			messages.push(dialog.message());
			void (dialog.type() === "prompt" ? dialog.accept("Rice bowl special") : dialog.accept());
		});
		await p.click("text=Save to recipes");
		// once saved, the meal no longer offers saving, and its name opens the saved recipe
		await p.waitForSelector("#plan-detail-view button:has-text('Save to recipes')", {
			state: "detached",
		});
		expect(messages).toEqual([
			"Save as a recipe named:",
			'Saved "Rice bowl special" to the Recipes tab.',
		]);
		expect(await apiJson("api/recipes/rice-bowl-special")).toMatchObject({
			servings: 5,
			steps: ["Cook rice", "Serve"],
		});

		await p.click("#plan-detail-view button.meal-open:has-text('Rice bowl')");
		await p.waitForSelector("#detail-view:not(.hidden)");
		expect(await p.textContent("#detail-view h2")).toBe("Rice bowl special");
	},
	TIMEOUT,
);

browserTest(
	"tapping a meal on the weekly menu opens its recipe, and back returns to the plan",
	async () => {
		const { savePlan } = await import("./plan-book.ts");
		await savePlan("Menu week", {
			store: { chain: "s-kaupat", storeId: "613756972", name: "Prisma Linnainmaa" },
			meals: [
				// planned from a saved recipe
				{
					name: "Thu dinner",
					dish: "Kanacurry",
					recipe: "kanacurry",
					servings: 5,
					steps: [],
					ingredients: [],
				},
				// not linked, but named like a saved recipe
				{ name: "Fri dinner", dish: "Lohikeitto", servings: 8, steps: [], ingredients: [] },
				// only on the plan, never saved as a recipe
				{
					name: "Sat dinner",
					dish: "Pinaattikeitto",
					servings: 8,
					prepMinutes: 10,
					cookMinutes: 20,
					steps: ["Boil the stock", "Blend in the spinach"],
					ingredients: [
						{ english: "spinach", finnish: ["pinaatti"], quantity: { amount: 400, unit: "g" } },
						{
							english: "salt",
							finnish: ["suola"],
							pantry: true,
							quantity: { amount: 5, unit: "g" },
						},
					],
				},
			],
			toBuy: { total: 0, lines: [] },
			pantry: { total: 0, lines: [] },
			balance: { balanced: true, issues: [], counts: {} },
			nutrition: { average: null, missing: [] },
			missing: [],
			unquantified: [],
			waste: { leftoverValue: 0 },
			pooling: { saved: 0 },
		});
		const p = current();
		await p.reload();
		await p.click("#tab-plans");
		await p.click("#plan-grid .card:has-text('Menu week')");
		await p.waitForSelector("#plan-detail-view:not(.hidden)");
		const meal = (dish: string) => `#plan-detail-view button.meal-open:has-text('${dish}')`;
		const backToPlan = async () => {
			// the way back is to the plan, and the Meal plans tab stays the current one
			expect(await p.textContent("#detail-view .navbar button.back")).toBe("Menu week");
			expect(await p.getAttribute("#tab-plans", "class")).toContain("active");
			await p.click("#detail-view .navbar button.back");
			await p.waitForSelector("#plan-detail-view:not(.hidden)");
			expect(await p.textContent("#plan-detail-view h2")).toBe("Menu week");
		};

		await p.click(meal("Kanacurry"));
		await p.waitForSelector("#detail-view:not(.hidden)");
		expect(await p.textContent("#detail-view h2")).toBe("Kanacurry");
		expect(await p.textContent("#detail-view")).toContain("Delete recipe");
		await backToPlan();

		await p.click(meal("Lohikeitto"));
		await p.waitForSelector("#detail-view:not(.hidden)");
		expect(await p.textContent("#detail-view h2")).toBe("Lohikeitto");
		await backToPlan();

		// a meal that is only on the plan shows the plan's own ingredients and method
		await p.click(meal("Pinaattikeitto"));
		await p.waitForSelector("#detail-view:not(.hidden)");
		expect(await p.textContent("#detail-view h2")).toBe("Pinaattikeitto");
		const shown = (await p.textContent("#detail-view")) ?? "";
		for (const text of [
			"Sat dinner",
			"8 servings",
			"spinach",
			"400 g",
			"salt · pantry",
			"Boil the stock",
			"Blend in the spinach",
		]) {
			expect(shown).toContain(text);
		}
		expect(shown).not.toContain("Delete recipe");
		expect(await p.isVisible("#detail-view button:has-text('Save to recipes')")).toBe(true);
		await backToPlan();

		// saving it from there puts it in the recipe book, and the meal then opens the saved recipe
		p.on(
			"dialog",
			(dialog) =>
				void (dialog.type() === "prompt" ? dialog.accept("Pinaattikeitto") : dialog.accept()),
		);
		await p.click(meal("Pinaattikeitto"));
		await p.click("#detail-view button:has-text('Save to recipes')");
		await p.waitForSelector("#plan-detail-view:not(.hidden)");
		expect(await apiJson("api/recipes/pinaattikeitto")).toMatchObject({
			servings: 8,
			steps: ["Boil the stock", "Blend in the spinach"],
		});
		await p.click(meal("Pinaattikeitto"));
		await p.waitForSelector("#detail-view:not(.hidden)");
		expect(await p.textContent("#detail-view")).toContain("Delete recipe");
		await backToPlan();
	},
	TIMEOUT,
);

browserTest(
	"a plan can be rated and deleted",
	async () => {
		const p = current();
		await p.click("#tab-plans");
		await p.click("#plan-grid .card");
		await p.waitForSelector("#plan-detail-view:not(.hidden)");
		await p.click("#plan-detail-view .stars button[title='5 stars']");
		await p.waitForTimeout(200);
		expect(await apiJson("api/plans/family-plan-4-12-nov")).toMatchObject({ rating: 5 });
		await p.click("#plan-detail-view .stars button[title='3 stars']");
		await p.waitForTimeout(200);
		await p.fill("#plan-detail-view textarea", "Too much rice");
		await p.click("#plan-detail-view button:has-text('Save review')");
		await p.waitForTimeout(200);
		expect(await apiJson("api/plans/family-plan-4-12-nov")).toMatchObject({
			rating: 3,
			review: "Too much rice",
		});

		p.once("dialog", (dialog) => dialog.accept());
		await p.click("#plan-detail-view button:has-text('Delete')");
		await p.waitForSelector("#plans-view:not(.hidden)");
		expect(await p.textContent("#plan-empty")).toContain("No meal plans saved yet");
		expect((await fetch(`${base}api/plans/family-plan-4-12-nov`)).status).toBe(404);
	},
	TIMEOUT,
);

browserTest(
	"backup exports a zip and imports one after a preview",
	async () => {
		const p = current();
		await p.click("#backup-open");
		await p.waitForSelector("#backup-view:not(.hidden)");
		expect(await p.textContent("#backup-view")).toContain("3 recipes · 1 meal plans");

		const [download] = await Promise.all([
			p.waitForEvent("download"),
			p.click("text=Export to zip"),
		]);
		const saved = join(dir, "export.zip");
		await download.saveAs(saved);
		const { unzipFiles } = await import("./zip.ts");
		const files = unzipFiles(new Uint8Array(await readFile(saved)));
		expect(JSON.parse(new TextDecoder().decode(files.get("recipes.json"))).recipes).toHaveLength(3);

		// a backup from elsewhere, with one recipe this book does not have
		const { zipFiles } = await import("./zip.ts");
		const now = new Date().toISOString();
		const incoming = zipFiles([
			{
				name: "recipes.json",
				data: new TextEncoder().encode(
					JSON.stringify({
						recipes: [
							{
								...recipe("Pinaattiletut", {}),
								id: "pinaattiletut",
								createdAt: now,
								updatedAt: now,
							},
						],
					}),
				),
			},
		]);
		const file = join(dir, "incoming.zip");
		await writeFile(file, incoming);
		await p.setInputFiles("#backup-view input[type=file]", file);
		await p.waitForSelector("#backup-view :text('1 recipes (1 new, 0 already here)')");
		await p.click("#backup-view button:has-text('Import')");
		await p.waitForSelector("#backup-view .result.ok");
		expect(await p.textContent("#backup-view .result.ok")).toContain(
			"Recipes: 1 added, 0 updated, 0 kept as they were",
		);
		expect(await apiJson("api/recipes/pinaattiletut")).toMatchObject({ name: "Pinaattiletut" });
		// the safety copy taken before the import shows up in the saved backups list
		await p.reload();
		await p.click("#backup-open");
		await p.waitForSelector("#backup-view :text('Before import')");
	},
	TIMEOUT,
);

browserTest(
	"the Claude buttons carry the recipe, the store, the house rules and the note",
	async () => {
		const p = current();
		await p.click("#grid .card:has-text('Kanacurry')");
		await p.waitForSelector("#detail-view:not(.hidden)");
		const cook = await decodedHref("#detail-view a:has-text('Cook with Claude')");
		expect(cook).toContain('Cook with me: "Kanacurry" for 4 people');
		const shop = await decodedHref("#detail-view a:has-text('Shop with Claude')");
		expect(shop).toContain(
			'storeId 613756972, storeName "Prisma Linnainmaa", includeLocation: true',
		);
		for (const text of [cook, shop]) {
			expect(text).toContain("Never choose Xtra own-brand products.");
			expect(text).toContain("Always pass avoidAllergens for cashew.");
		}

		await p.click("#tab-plans");
		await p.waitForSelector("#plan-starter a");
		const family = await decodedHref("#plan-starter a");
		expect(family).toContain("First ask me two quick questions");
		expect(family).toMatch(/66 portions in total/);
		expect(family).toContain("Never choose Xtra own-brand products.");
	},
	TIMEOUT,
);

browserTest(
	"shared Instagram posts wait in the inbox, with a Claude link to add each one",
	async () => {
		const p = current();
		expect(await p.isHidden("#inbox")).toBe(true);
		const { addInstagramDraft } = await import("./draft-book.ts");
		await addInstagramDraft({
			source: "https://www.instagram.com/p/Wrap123/",
			author: "jalal.cook",
			title: "Korean BBQ Chicken Wraps",
			lines: ["Korean BBQ Chicken Wraps", "", "- 900 g chicken thighs", "1. Air fry."],
		});
		await p.reload();
		await p.waitForSelector("#inbox .inbox-item");
		expect(await p.textContent("#inbox h3")).toBe("Korean BBQ Chicken Wraps");
		expect(await p.textContent("#inbox")).toContain("@jalal.cook");
		const message = await decodedHref("#inbox a.btn.primary");
		expect(message).toContain('draft "instagram-Wrap123"');
		expect(message).toContain('fromDraft "instagram-Wrap123"');
		expect(message).toContain("Always pass avoidAllergens for cashew.");
		expect(await p.getAttribute("#inbox a:has-text('Open post')", "href")).toBe(
			"https://www.instagram.com/p/Wrap123/",
		);

		p.once("dialog", (dialog) => dialog.accept());
		await p.click("#inbox button:has-text('Remove')");
		await p.waitForSelector("#inbox.hidden", { state: "attached" });
		const { listDrafts } = await import("./draft-book.ts");
		expect(await listDrafts()).toEqual([]);
	},
	TIMEOUT,
);

browserTest(
	"a photo from the phone is shrunk, kept in the inbox and handed to Claude",
	async () => {
		const p = current();
		// Larger than the app sends, like a real camera picture
		const big = z.string().parse(
			await p.evaluate(`(() => {
				const canvas = document.createElement("canvas");
				canvas.width = 3000;
				canvas.height = 4000;
				canvas.getContext("2d").fillRect(100, 100, 900, 900);
				return canvas.toDataURL("image/png").split(",")[1];
			})()`),
		);
		await p.setInputFiles("#photo-input", {
			name: "page.png",
			mimeType: "image/png",
			buffer: Buffer.from(big, "base64"),
		});
		await p.waitForSelector("#inbox .photos img");
		const size = () =>
			p.evaluate(`(async () => {
			const image = document.querySelector("#inbox .photos img");
			await image.decode();
			return [image.naturalWidth, image.naturalHeight];
		})()`);
		expect(await size()).toEqual([1800, 2400]);
		// Turning needs the cleaner (Python with OpenCV), which CI always has
		if (process.env.CI || (await p.isVisible("#inbox button:has-text('Show original')"))) {
			await p.click("#inbox button[aria-label='Turn photo 1']");
			await p.waitForSelector("#inbox .photos img[src$='clean-1']");
			expect(await size()).toEqual([2400, 1800]);
			await p.click("#inbox button:has-text('Show original')");
			await p.waitForSelector("#inbox .photos img[src$='original-1']");
			expect(await p.isVisible("#inbox button:has-text('Clean up')")).toBe(true);
		}
		const message = await decodedHref("#inbox a.btn.primary");
		expect(message).toContain("get_recipe_draft_photo");
		expect(message).toContain("metric for Finland");
		expect(await p.isVisible("#inbox a:has-text('Open post')")).toBe(false);
	},
	TIMEOUT,
);

browserTest(
	"a picture is added to a recipe, shows in the list, and is removed again",
	async () => {
		const p = current();
		const png = z.string().parse(
			await p.evaluate(`(() => {
				const canvas = document.createElement("canvas");
				canvas.width = 1600;
				canvas.height = 1200;
				canvas.getContext("2d").fillRect(100, 100, 900, 900);
				return canvas.toDataURL("image/png").split(",")[1];
			})()`),
		);
		await p.click("#grid .card:has-text('Kanacurry')");
		await p.click("#detail-view summary:has-text('More')");
		await p.setInputFiles("#detail-view input[type=file]", {
			name: "dish.png",
			mimeType: "image/png",
			buffer: Buffer.from(png, "base64"),
		});
		await p.waitForSelector("#detail-view img.dish");
		const width =
			"document.querySelector('#detail-view img.dish').decode().then(() => document.querySelector('#detail-view img.dish').naturalWidth)";
		expect(z.number().parse(await p.evaluate(width))).toBe(1000);
		await p.click("#detail-view .back");
		expect(await p.locator("#grid .tile-icon img").count()).toBe(1);

		await p.click("#grid .card:has-text('Kanacurry')");
		await p.click("#detail-view summary:has-text('More')");
		p.once("dialog", (dialog) => dialog.accept());
		await p.click("#detail-view button:has-text('Remove picture')");
		await p.waitForSelector("#detail-view img.dish", { state: "detached" });
		const { findRecipe } = await import("./recipe-book.ts");
		expect((await findRecipe("kanacurry"))?.picture).toBeUndefined();
	},
	TIMEOUT,
);

browserTest(
	"cook mode ticks off ingredients, shows one step at a time and runs its timers",
	async () => {
		const p = current();
		const { saveRecipe } = await import("./recipe-book.ts");
		await saveRecipe(
			recipe("Pasta", {
				steps: [
					"Boil 200 g pasta for 8-10 minutes",
					"Bake 1 hour 20 min at 180 °C, then rest ½ h",
					"Serve",
				],
			}),
		);
		await p.reload();
		await p.click("#grid .card:has-text('Pasta')");
		await p.click("#detail-view button[aria-label='More servings']");
		await p.click("#detail-view button:has-text('Start cooking')");
		await p.waitForSelector("#cook-view :text('500 g rice')");
		await p.check("#cook-view input[type=checkbox]");
		await p.click("#cook-view button:has-text('Start')");
		expect(await p.textContent("#cook-view .cook-step")).toContain("Boil 200 g pasta");
		await p.click("#cook-view button:has-text('8-10 minutes')");
		await p.waitForSelector("#timers .timer:has-text('Step 1')");
		expect(await p.textContent("#timers .left")).toMatch(/^(8:00|7:5\d)$/);
		await p.click("#cook-view button:has-text('Next')");
		const times = await p.locator("#cook-view .cook-step + .row button").allTextContents();
		expect(times).toEqual(["⏱️ 1 hour 20 min", "⏱️ ½ h"]);
		await p.click("#cook-view button:has-text('Next')");
		await p.click("#cook-view button:has-text('Finish')");
		await p.waitForSelector("#detail-view:not(.hidden)");
		// Still running after the cook has left the method
		await p.click("#timers button:has-text('Stop')");
		expect(await p.locator("#timers .timer").count()).toBe(0);
	},
	TIMEOUT,
);

browserTest(
	"a week is planned by hand and by suggestion, then priced and opened",
	async () => {
		const p = current();
		let sent: unknown;
		await p.route("**/api/plans", (route) => {
			if (route.request().method() !== "POST") return route.fallback();
			sent = route.request().postDataJSON();
			return route.fulfill({ status: 202, json: { started: true } });
		});
		await p.route("**/api/plan-job", (route) =>
			route.fulfill({ json: { job: { status: "done", plan: "family-plan-4-12-nov" } } }),
		);
		await p.route("**/api/plan-suggestion", (route) => {
			const { days } = z
				.object({ days: z.array(z.object({ recipe: z.string().nullable() })) })
				.parse(route.request().postDataJSON());
			return route.fulfill({ json: { recipes: days.map((d) => d.recipe ?? "lohikeitto") } });
		});
		await p.click("#tab-plans");
		await p.click("#plan-starter button:has-text('Plan a week')");
		const save = "#builder-view button:has-text('Price and save')";
		const day = (n: number) => p.locator("#builder-view .builder-day select").nth(n);
		await day(0).selectOption("kanacurry");
		await day(1).selectOption("-");
		expect(await p.isDisabled(save)).toBe(true);
		await p.fill("#builder-view input[aria-label='Budget in euros']", "120");
		await p.click("#builder-view button:has-text('Suggest dinners')");
		await p.waitForSelector(`${save}:not([disabled])`);
		expect(await day(0).inputValue()).toBe("kanacurry");
		expect(await day(2).inputValue()).toBe("lohikeitto");
		await p.click(save);
		await p.waitForSelector("#plan-detail-view:not(.hidden)");
		const body = z
			.object({
				budget: z.number(),
				meals: z.array(z.object({ recipe: z.string(), servings: z.number(), date: z.string() })),
			})
			.parse(sent);
		expect(body.budget).toBe(120);
		expect(body.meals).toHaveLength(8);
		expect(body.meals[0]).toMatchObject({ recipe: "kanacurry", servings: 5 });
		expect(body.meals[1]).toMatchObject({ recipe: "lohikeitto", servings: 8 });
	},
	TIMEOUT,
);

browserTest(
	"another product is picked for an ingredient, never one with a flagged label",
	async () => {
		const p = current();
		const product = { price: 7.5, unitPrice: "15,00 €/kg", imageUrl: null };
		await p.route("**/api/products?*", (route) =>
			route.fulfill({
				json: {
					products: [
						{ ...product, id: "1", name: "Pähkinälohi", allergens: ["cashew"] },
						{ ...product, id: "2", name: "Lohifilee 500 g", allergens: [] },
					],
				},
			}),
		);
		await p.click("#grid .card:has-text('Lohikeitto')");
		await p.click("#detail-view button[aria-label='Change product for salmon']");
		await p.waitForSelector("#detail-view .swap li");
		expect(await p.locator("#detail-view .swap li button").count()).toBe(1);
		await p.click("#detail-view .swap li button");
		await p.waitForSelector("#detail-view ul.ing :text('Lohifilee 500 g')");
		expect(await apiJson("api/recipes/lohikeitto")).toMatchObject({
			ingredients: [{ english: "salmon", product: { id: "2", name: "Lohifilee 500 g" } }],
		});
	},
	TIMEOUT,
);

browserTest(
	"the Prices box starts a pricing run and shows the new prices when it ends",
	async () => {
		const p = current();
		let asked = 0;
		let scope: unknown;
		const report = { startedAt: "2026-12-22T00:00:00Z", total: 3, recipes: [] };
		await p.route("**/api/pricing", (route) => {
			if (route.request().method() === "POST") {
				scope = route.request().postDataJSON();
				return route.fulfill({ status: 202, json: { total: 3 } });
			}
			asked++;
			return route.fulfill({ json: { running: asked === 1, report } });
		});
		await p.waitForSelector("#pricing-missing:not([disabled])");
		expect(await p.textContent("#pricing-status")).toContain("have no price");
		await p.click("#pricing-missing");
		await p.waitForSelector("#pricing-status:has-text('0 of 3')");
		expect(await p.isDisabled("#pricing-all")).toBe(true);
		await p.waitForSelector("#pricing-missing:not([disabled])");
		expect(scope).toEqual({ scope: "unpriced" });
	},
	TIMEOUT,
);

browserTest(
	"the Offers tab waits for slow shops, then filters and sorts",
	async () => {
		const p = current();
		const salmon = {
			id: "1",
			name: "Lohifilee",
			category: "Fish",
			price: 8.89,
			perKg: true,
			regularPrice: 9.89,
			savingPercent: 10,
			needsApp: "Lidl Plus",
			validUntil: "2099-12-24",
			url: "https://www.lidl.fi/p/1",
		};
		const chocolate = {
			id: "2",
			name: "Suklaalevy",
			category: "Sweets and snacks",
			price: null,
			perKg: false,
			regularPrice: 3.85,
			savingPercent: 35,
			multiBuy: { quantity: 4, price: 10 },
			url: null,
		};
		const boots = {
			id: "3",
			name: "Talvisaappaat",
			category: "Clothes",
			price: null,
			perKg: false,
			middleAisle: true,
			url: "https://www.lidl.fi/p/3",
		};
		let asked = 0;
		await p.route("**/api/offers", (route) => {
			const ready = asked++ > 0;
			return route.fulfill({
				json: {
					shops: [
						{ shop: "lidl", name: "Lidl", status: "ready", offers: [salmon, boots] },
						{
							shop: "s",
							name: "Prisma",
							status: ready ? "ready" : "loading",
							offers: ready ? [chocolate] : [],
						},
					],
				},
			});
		});
		await p.click("#tab-offers");
		await p.waitForSelector("#offer-status:has-text('Prisma')");
		expect(await p.textContent("#offer-list")).toContain("8.89 €/kg");
		await p.waitForSelector(".offer:has-text('Suklaalevy')");
		expect(await p.textContent(".offer:has-text('Suklaalevy')")).toContain("4 for 10.00 €");
		expect(await p.textContent("#offer-status")).toBe("");
		// Things that are not food stay out of the food offers
		expect(await p.locator(".offer").count()).toBe(2);
		await p.selectOption("#offer-sort", "saving");
		expect(await p.textContent(".offer >> nth=0")).toContain("Suklaalevy");
		await p.selectOption("#offer-shop", "lidl");
		expect(await p.locator(".offer").count()).toBe(1);
		expect(await p.textContent(".offer")).toContain("Lidl Plus app");
		await p.fill("#offer-search", "maito");
		expect(await p.textContent("#offer-list")).toContain("No offers match.");
		await p.fill("#offer-search", "");
		await p.selectOption("#offer-kind", "middle");
		expect(await p.locator(".offer").count()).toBe(1);
		expect(await p.textContent(".offer")).toContain("see lidl.fi");
		expect(await p.locator("#offer-shop").isVisible()).toBe(false);
	},
	TIMEOUT,
);

browserTest(
	"the Offers tab shows a long category in part until asked for the rest",
	async () => {
		const p = current();
		const offers = Array.from({ length: 60 }, (_, n) => ({
			id: String(n),
			name: `Jogurtti ${n}`,
			category: "Dairy and eggs",
			price: 1,
			perKg: false,
			savingPercent: 60 - n,
			needsCard: "Plussa",
			url: null,
		}));
		await p.route("**/api/offers", (route) =>
			route.fulfill({
				json: { shops: [{ shop: "k", name: "K-Citymarket", status: "ready", offers }] },
			}),
		);
		await p.click("#tab-offers");
		await p.waitForSelector(".offer");
		expect(await p.locator(".offer").count()).toBe(20);
		expect(await p.textContent(".offer >> nth=0")).toContain("Plussa card");
		await p.click("text=Show 40 more");
		expect(await p.locator(".offer").count()).toBe(60);
	},
	TIMEOUT,
);

browserTest(
	"the recipe list can show only what is on offer, the most worthwhile first",
	async () => {
		const p = current();
		const match = (ingredient: string, shop: string, name: string, savingPercent: number) => ({
			ingredient,
			shop,
			shopName: shop === "lidl" ? "Lidl" : "Prisma",
			offer: { id: name, name, savingPercent, validUntil: "2099-12-24" },
		});
		let asked = 0;
		await p.route("**/api/recipe-offers", (route) => {
			const ready = asked++ > 0;
			return route.fulfill({
				json: {
					shops: [
						{ shop: "s", name: "Prisma", status: ready ? "ready" : "loading" },
						{ shop: "lidl", name: "Lidl", status: "ready" },
					],
					recipes: {
						kanacurry: { score: 10, offers: [match("chicken", "lidl", "Kanafilee", 10)] },
						...(ready && {
							lohikeitto: { score: 90, offers: [match("salmon", "s", "Lohifilee", 47)] },
						}),
					},
				},
			});
		});
		const cards = () => p.locator("#grid .card h2").allTextContents();
		expect(await cards()).toHaveLength(3);
		await p.selectOption("#on-offer", "any");
		await p.waitForSelector("#recipe-offer-status:has-text('Prisma')");
		await p.waitForSelector("#grid .card:has-text('Lohikeitto')");
		expect(await cards()).toEqual(["Lohikeitto", "Kanacurry"]);
		expect(await p.textContent("#grid .card >> nth=0")).toContain("Lohifilee −47 % · Prisma");
		await p.selectOption("#on-offer", "lidl");
		expect(await cards()).toEqual(["Kanacurry"]);
		await p.selectOption("#on-offer", "");
		expect(await cards()).toHaveLength(3);
		expect(await p.inputValue("#sort")).toBe("rating");
		expect(await p.textContent("#recipe-offer-status")).toBe("");
	},
	TIMEOUT,
);

browserTest(
	"on a phone nothing is too small to tap, runs off the side or makes the page zoom",
	async () => {
		const p = current();
		await p.setViewportSize({ width: 320, height: 568 });
		const problems = () =>
			p.evaluate(`(() => {
				const found = [];
				const wide = document.documentElement.scrollWidth - innerWidth;
				if (wide > 0) found.push("page is " + wide + "px too wide");
				for (const node of document.querySelectorAll("button, a, select, input, summary, textarea")) {
					const { width, height } = node.getBoundingClientRect();
					// A box inside a label is tapped through the whole label
					if (width === 0 || node.closest("label")) continue;
					const name = node.getAttribute("aria-label") || node.textContent.trim();
					if (height < 43.5) found.push(name + ": " + height + "px high");
				}
				for (const field of document.querySelectorAll("select, input, textarea")) {
					// iPhones zoom in on a field whose text is smaller than this
					if (parseFloat(getComputedStyle(field).fontSize) < 16) found.push((field.id || field.ariaLabel) + ": small text");
				}
				return found;
			})()`);
		expect(await problems()).toEqual([]);
		await p.click("#grid .card:has-text('Kanacurry')");
		await p.click("#detail-view summary:has-text('More')");
		expect(await problems()).toEqual([]);
		await p.click("#tab-plans");
		expect(await problems()).toEqual([]);
		await p.click("#plan-starter button:has-text('Plan a week')");
		expect(await problems()).toEqual([]);
		await p.click("#tab-sousvide");
		await p.waitForSelector("#sousvide-view .field");
		expect(await problems()).toEqual([]);
	},
	TIMEOUT,
);
