import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { applyBackup, BackupError, buildBackup } from "./backup.ts";
import { listDrafts } from "./draft-book.ts";
import { postImage } from "./instagram.ts";
import { processPhoto } from "./photo-tool.ts";
import { pictureId } from "./pictures.ts";
import {
	deleteRecipe,
	findRecipe,
	rateRecipe,
	saveRecipe,
	setRecipePicture,
} from "./recipe-book.ts";
import { registerRecipeBookTools } from "./tools/recipe-book.ts";
import { handleUiRequest, setWebFetchForTests } from "./ui-server.ts";
import { extractRecipe, fetchDishPicture } from "./web-recipe.ts";
import { zipFiles } from "./zip.ts";

const python = process.env.RUOKA_PYTHON || "python3";
const photosDir = join(import.meta.dirname, "photos");
async function runPython(args: string[], stdin?: Uint8Array): Promise<Uint8Array> {
	const child = Bun.spawn([python, ...args], { stdin: stdin ?? "ignore", stdout: "pipe" });
	const out = await new Response(child.stdout).bytes();
	if ((await child.exited) !== 0) throw new Error(`${args[0]} failed`);
	return out;
}
const hasOpenCv = Bun.spawnSync([python, "-c", "import cv2"], { stderr: "ignore" }).success;
// Without OpenCV these cannot run on a developer's machine, but they must never be missed in CI
// Each starts the cleaner several times, which on a busy machine takes longer than the usual 5 seconds
const withCleaner = (name: string, run: () => Promise<void>) =>
	test.if(hasOpenCv || Boolean(process.env.CI))(name, run, 30_000);

const LookSchema = z.object({
	width: z.number(),
	height: z.number(),
	points: z.array(z.tuple([z.number(), z.number(), z.number()])),
	white: z.number(),
});
async function look(jpeg: Uint8Array, points: Array<[number, number]> = []) {
	const out = await runPython([join(photosDir, "look.py"), JSON.stringify(points)], jpeg);
	return LookSchema.parse(JSON.parse(new TextDecoder().decode(out)));
}

let sample = new Uint8Array();
// The same page filling the photo, so its picture is the only thing with four corners
let closeUp = new Uint8Array();
beforeAll(async () => {
	if (!hasOpenCv) return;
	sample = new Uint8Array(await runPython([join(photosDir, "sample.py")]));
	closeUp = new Uint8Array(await runPython([join(photosDir, "sample.py"), "close"]));
});

let dir = "";
beforeEach(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = await mkdtemp(join(tmpdir(), "ruoka-pictures-"));
	process.env.RUOKA_DATA_DIR = dir;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const jpeg = (...rest: number[]) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...rest]);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const send = (path: string, method = "GET", body?: unknown, type = "application/json") =>
	handleUiRequest(
		new Request(`http://x${path}`, {
			method,
			...(body !== undefined && { headers: { "Content-Type": type }, body: JSON.stringify(body) }),
		}),
	);
const bytesOf = async (path: string) => new Uint8Array(await (await send(path)).arrayBuffer());
const stored = () => readdir(join(dir, "pictures")).catch(() => []);
const recipe = (name: string) => ({
	name,
	servings: 4,
	steps: ["Cook"],
	tags: [],
	ingredients: [{ english: "rice", finnish: ["riisi"] }],
});

withCleaner("a photographed page is straightened and whitened, and can be put back", async () => {
	expect((await send("/api/drafts/photo", "POST", { photos: [base64(sample)] })).status).toBe(200);
	const [draft] = await listDrafts();
	expect(draft?.views).toEqual([{ clean: true, turn: 0 }]);
	const url = `/api/drafts/${draft?.id}/photos/1`;

	const page = await look(await bytesOf(url), [
		[0.03, 0.5],
		[0.97, 0.9],
	]);
	expect(page.height / page.width).toBeCloseTo(1.4, 1);
	for (const point of page.points) expect(Math.min(...point)).toBeGreaterThan(245);

	expect((await send(url, "PUT", { clean: true, turn: 1 })).status).toBe(200);
	const turned = await look(await bytesOf(url));
	expect(turned.width).toBeGreaterThan(turned.height);

	expect((await send(url, "PUT", { clean: false, turn: 0 })).status).toBe(200);
	expect(await bytesOf(url)).toEqual(sample);

	expect((await send(url, "PUT", { clean: true, turn: 4 })).status).toBe(400);
	expect((await send(url, "PUT", { clean: true, turn: 0 }, "text/plain")).status).toBe(415);
	expect(
		(await send(`/api/drafts/${draft?.id}/photos/2`, "PUT", { clean: true, turn: 0 })).status,
	).toBe(404);
	await send(`/api/drafts/${draft?.id}`, "DELETE");
	expect(await readdir(join(dir, "draft-photos"))).toEqual([]);
});

withCleaner(
	"a page that fills the photo keeps its recipe, and its dish keeps its colours",
	async () => {
		await send("/api/drafts/photo", "POST", { photos: [base64(closeUp)] });
		const [draft] = await listDrafts();
		const page = await look(await bytesOf(`/api/drafts/${draft?.id}/photos/1`), [
			[0.5, 0.32],
			[0.13, 0.2],
			[0.97, 0.9],
		]);
		// All of the page, not only the picture on it
		expect([page.width, page.height]).toEqual([1000, 1400]);
		const [soup, plate, paper] = page.points;
		expect(soup?.[0]).toBeGreaterThan((soup?.[1] ?? 0) + 60);
		expect(soup?.[1]).toBeLessThan(110);
		expect(plate?.[2]).toBeLessThan(160);
		expect(Math.min(...(paper ?? [0]))).toBeGreaterThan(245);
	},
);

withCleaner("the dish on the page becomes the recipe's picture by itself", async () => {
	await send("/api/drafts/photo", "POST", { photos: [base64(closeUp)] });
	const [draft] = await listDrafts();
	expect(draft?.picture).toBe(true);
	const url = `/api/drafts/${draft?.id}/picture`;
	const dish = await look(await bytesOf(url), [
		[0.5, 0.5],
		[0.03, 0.05],
	]);
	// sample.py draws it 800 wide and 500 high
	expect(dish.width / dish.height).toBeCloseTo(1.6, 1);
	expect(dish.points[0]?.[0]).toBeGreaterThan((dish.points[0]?.[1] ?? 0) + 60);
	expect(dish.white).toBeLessThan(0.01);

	await send(`/api/drafts/${draft?.id}/photos/1`, "PUT", { clean: true, turn: 1 });
	const turned = await look(await bytesOf(url));
	expect(turned.height).toBeGreaterThan(turned.width);

	const server = new McpServer({ name: "t", version: "1" });
	registerRecipeBookTools(server);
	const client = new Client({ name: "t", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	const picture = await bytesOf(url);
	await client.callTool({
		name: "save_recipe",
		arguments: { ...recipe("Tomato soup"), fromDraft: draft?.id },
	});
	const saved = await findRecipe("tomato-soup");
	expect(await bytesOf(`/api/pictures/${saved?.picture}`)).toEqual(picture);
	expect(await readdir(join(dir, "draft-photos"))).toEqual([]);
	await client.close();
});

withCleaner("a photo of only food is not whitened", async () => {
	const dish = await processPhoto(
		{
			op: "dish",
			view: { clean: false, turn: 0 },
			box: { left: 0.1, top: 0.143, right: 0.9, bottom: 0.5 },
		},
		closeUp,
	);
	if (!dish) throw new Error("no cut");
	const page = await processPhoto({ op: "page", view: { clean: true, turn: 0 } }, dish);
	if (!page) throw new Error("no page");
	const points: Array<[number, number]> = [
		[0.5, 0.5],
		[0.05, 0.05],
	];
	const [before, after] = [await look(dish, points), await look(page, points)];
	for (const [i, point] of before.points.entries()) {
		for (const [c, value] of point.entries()) {
			expect(Math.abs(value - (after.points[i]?.[c] ?? 0))).toBeLessThan(6);
		}
	}
	expect(await processPhoto({ op: "findDish", turn: 0 }, dish)).toBeNull();
});

test("a photo that cannot be cleaned is kept as it was taken", async () => {
	await send("/api/drafts/photo", "POST", { photos: [base64(jpeg(1))] });
	const [draft] = await listDrafts();
	expect(draft?.views).toEqual([{ clean: false, turn: 0 }]);
	const url = `/api/drafts/${draft?.id}/photos/1`;
	expect((await send(url, "PUT", { clean: true, turn: 0 })).status).toBe(502);
	expect(await bytesOf(url)).toEqual(jpeg(1));
});

test("without Python the photo is kept as it was taken", async () => {
	const before = process.env.RUOKA_PYTHON;
	process.env.RUOKA_PYTHON = "/nowhere/python";
	try {
		expect(await processPhoto({ op: "picture" }, jpeg(1))).toBeNull();
	} finally {
		if (before === undefined) delete process.env.RUOKA_PYTHON;
		else process.env.RUOKA_PYTHON = before;
	}
});

withCleaner(
	"Claude checks the cut of the dish, and the recipe keeps it in its real colours",
	async () => {
		await send("/api/drafts/photo", "POST", { photos: [base64(sample)] });
		const [draft] = await listDrafts();
		const server = new McpServer({ name: "t", version: "1" });
		registerRecipeBookTools(server);
		const client = new Client({ name: "t", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(a), client.connect(b)]);

		// Where sample.py puts the picture on the page
		const box = { left: 0.12, top: 0.16, right: 0.88, bottom: 0.48 };
		const seen = await client.callTool({
			name: "get_recipe_draft_photo",
			arguments: { draft: draft?.id, photo: 1, dish: box },
		});
		const [shown] = z
			.array(z.object({ type: z.literal("image"), data: z.string() }))
			.parse(seen.content);
		const cut = await look(new Uint8Array(Buffer.from(shown?.data ?? "", "base64")), [
			[0.5, 0.5],
			[0.05, 0.05],
		]);
		const [soup, plate] = cut.points;
		expect(soup?.[0]).toBeGreaterThan((soup?.[1] ?? 0) + 60);
		// The background of the picture stays a colour; the cleaned page would show it nearly white
		expect(plate?.[2]).toBeLessThan(140);

		const tiny = await client.callTool({
			name: "get_recipe_draft_photo",
			arguments: { draft: draft?.id, dish: { left: 0.5, top: 0.5, right: 0.4, bottom: 0.6 } },
		});
		expect(tiny.isError).toBe(true);

		await client.callTool({
			name: "save_recipe",
			arguments: { ...recipe("Tomato soup"), fromDraft: draft?.id, dishPhoto: { photo: 1, box } },
		});
		const saved = await findRecipe("tomato-soup");
		expect(await bytesOf(`/api/pictures/${saved?.picture}`)).toEqual(
			new Uint8Array(Buffer.from(shown?.data ?? "", "base64")),
		);
		expect(await listDrafts()).toEqual([]);
		await client.close();
	},
);

test("a bad cut does not stop the recipe from being saved", async () => {
	await send("/api/drafts/photo", "POST", { photos: [base64(jpeg(1))] });
	const [draft] = await listDrafts();
	const server = new McpServer({ name: "t", version: "1" });
	registerRecipeBookTools(server);
	const client = new Client({ name: "t", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	const result = await client.callTool({
		name: "save_recipe",
		arguments: {
			...recipe("Soup"),
			fromDraft: draft?.id,
			dishPhoto: { photo: 1, box: { left: 0, top: 0, right: 1, bottom: 1 } },
		},
	});
	expect(JSON.stringify(result.content)).toContain("pictureProblem");
	expect(await findRecipe("soup")).toBeDefined();
	await client.close();
});

test("a picture is added, kept through edits and ratings, and removed by hand", async () => {
	await saveRecipe(recipe("Rice"));
	const before = await findRecipe("rice");
	const put = await send("/api/recipes/rice/picture", "PUT", { picture: base64(jpeg(1)) });
	expect(put.status).toBe(200);
	const id = pictureId(jpeg(1));
	const served = await send(`/api/pictures/${id}`);
	expect(served.headers.get("content-type")).toBe("image/jpeg");
	expect(new Uint8Array(await served.arrayBuffer())).toEqual(jpeg(1));

	await saveRecipe({ ...recipe("Rice"), servings: 6 });
	await rateRecipe("rice", 4);
	expect(await findRecipe("rice")).toMatchObject({ picture: id, servings: 6, rating: 4 });
	expect((await findRecipe("rice"))?.createdAt).toBe(before?.createdAt ?? "");

	await send("/api/recipes/rice/picture", "PUT", { picture: base64(jpeg(2)) });
	expect(await stored()).toEqual([`${pictureId(jpeg(2))}.jpg`]);
	expect((await send("/api/recipes/rice/picture", "DELETE")).status).toBe(200);
	expect((await findRecipe("rice"))?.picture).toBeUndefined();
	expect(await stored()).toEqual([]);
});

test("only JPEG pictures are taken, and only pictures are served", async () => {
	await saveRecipe(recipe("Rice"));
	const url = "/api/recipes/rice/picture";
	const svg = new TextEncoder().encode("<svg onload=alert(1)>");
	expect((await send(url, "PUT", { picture: base64(svg) })).status).toBe(400);
	expect((await send(url, "PUT", { picture: base64(jpeg(1)) }, "text/plain")).status).toBe(415);
	expect(
		(await send("/api/recipes/none/picture", "PUT", { picture: base64(jpeg(1)) })).status,
	).toBe(404);
	for (const id of ["..%2Frecipes.json", "x", "0".repeat(32)]) {
		expect((await send(`/api/pictures/${id}`)).status).toBe(404);
	}
	expect(await stored()).toEqual([]);
});

test("a picture two recipes share stays until neither uses it", async () => {
	await saveRecipe(recipe("One"), jpeg(1));
	await saveRecipe(recipe("Two"), jpeg(1));
	await deleteRecipe("one");
	expect(await stored()).toHaveLength(1);
	await deleteRecipe("two");
	expect(await stored()).toEqual([]);
});

test("a backup carries the pictures, and a damaged one is refused before anything changes", async () => {
	await saveRecipe(recipe("Rice"), jpeg(1));
	const id = pictureId(jpeg(1));
	const { bytes } = await buildBackup();
	await setRecipePicture("rice", null);
	expect(await stored()).toEqual([]);
	await applyBackup(bytes, "update");
	expect((await findRecipe("rice"))?.picture).toBe(id);
	expect(await bytesOf(`/api/pictures/${id}`)).toEqual(jpeg(1));

	const rice = await findRecipe("rice");
	const entry = (name: string, data: unknown) => ({
		name,
		data: data instanceof Uint8Array ? data : new TextEncoder().encode(JSON.stringify(data)),
	});
	const book = entry("recipes.json", { recipes: [rice] });
	const damaged = zipFiles([book, entry(`pictures/${id}.jpg`, jpeg(9))]);
	await expect(applyBackup(damaged, "replace")).rejects.toThrow(BackupError);

	// A backup whose picture is missing, or whose name is not one, gives the recipe without it
	await setRecipePicture("rice", null);
	await applyBackup(zipFiles([book]), "update");
	expect((await findRecipe("rice"))?.picture).toBeUndefined();
	const odd = entry("recipes.json", { recipes: [{ ...rice, picture: "../../secret" }] });
	await applyBackup(zipFiles([odd]), "update");
	expect((await findRecipe("rice"))?.picture).toBeUndefined();
});

test("the site's picture is found in each form schema.org allows", () => {
	const page = (image: unknown) =>
		extractRecipe(
			`<script type="application/ld+json">${JSON.stringify({ "@type": "Recipe", name: "Soup", recipeIngredient: ["1 onion"], recipeInstructions: "Cook", image })}</script>`,
			"https://example.com/soup",
		)?.image;
	expect(page("https://cdn.example.com/a.jpg?w=1&amp;h=2")).toBe(
		"https://cdn.example.com/a.jpg?w=1&h=2",
	);
	expect(page(["/a.jpg", "/b.jpg"])).toBe("https://example.com/a.jpg");
	expect(page({ "@type": "ImageObject", url: "/c.jpg" })).toBe("https://example.com/c.jpg");
	expect(page([{ "@type": "ImageObject", contentUrl: ["/d.jpg"] }])).toBe(
		"https://example.com/d.jpg",
	);
	for (const none of [undefined, null, "", 5, [], {}, "data:image/png;base64,AA", "javascript:x"]) {
		expect(page(none)).toBeUndefined();
	}
});

test("a post's picture is read from the embed page or the preview tag", () => {
	expect(
		postImage(
			'<img alt="x" class="EmbeddedMediaImage" src="https://cdn.example.com/a.jpg?a=1&amp;b=2">',
		),
	).toBe("https://cdn.example.com/a.jpg?a=1&b=2");
	expect(postImage('<meta property="og:image" content="https://cdn.example.com/b.jpg" />')).toBe(
		"https://cdn.example.com/b.jpg",
	);
	expect(postImage("<p>nothing</p>")).toBeUndefined();
});

test("a picture is never fetched from the home network, also after a redirect", async () => {
	const asked: string[] = [];
	const redirecting = async (url: URL) => {
		asked.push(url.toString());
		return new Response(null, {
			status: 302,
			headers: { Location: "http://192.168.1.10/cam.jpg" },
		});
	};
	expect(await fetchDishPicture("http://homeassistant/x.jpg", redirecting)).toBeNull();
	expect(await fetchDishPicture("https://example.com/x.jpg", redirecting)).toBeNull();
	expect(asked).toEqual(["https://example.com/x.jpg"]);
	const huge = async () => new Response(new Uint8Array(11 * 1024 * 1024));
	expect(await fetchDishPicture("https://example.com/x.jpg", huge)).toBeNull();
	expect(
		await fetchDishPicture("https://example.com/x.jpg", async () => new Response("<svg/>")),
	).toBeNull();
});

withCleaner("recipes shared from the web and Instagram come with their picture", async () => {
	const page = `<script type="application/ld+json">${JSON.stringify({ "@type": "Recipe", name: "Web soup", recipeIngredient: ["1 onion"], recipeInstructions: "Cook", image: "/soup.jpg" })}</script>`;
	const post = `<img class="EmbeddedMediaImage" src="https://cdn.example.com/soup.jpg"><div class="Caption">Insta soup<br />Cook</div>`;
	setWebFetchForTests(async (url) => {
		if (url.pathname.endsWith(".jpg")) return new Response(sample);
		return new Response(url.hostname.endsWith("instagram.com") ? post : page);
	});
	try {
		await send("/api/recipes/import-url", "POST", { url: "https://example.com/soup" });
		const saved = await findRecipe("web-soup");
		const size = await look(await bytesOf(`/api/pictures/${saved?.picture}`));
		expect(Math.max(size.width, size.height)).toBe(1000);

		await send("/api/recipes/import-url", "POST", { url: "https://www.instagram.com/p/ABCDE1/" });
		const [draft] = await listDrafts();
		expect(draft).toMatchObject({ picture: true });
		expect((await bytesOf(`/api/drafts/${draft?.id}/picture`)).length).toBeGreaterThan(1000);
	} finally {
		setWebFetchForTests(fetch);
	}
});
