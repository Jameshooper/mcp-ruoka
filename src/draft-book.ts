import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import type { InstagramPost } from "./instagram.ts";
import { type DishBox, type PhotoView, processPhoto } from "./photo-tool.ts";
import { isJpeg, isPicture } from "./pictures.ts";

// Recipes from places with no recipe data (Instagram captions, photos of a cookbook page) wait here
// until Claude turns them into proper recipes: the app itself cannot read amounts out of free text or
// translate ingredient names into shop search terms.

const DraftSchema = z.object({
	id: z.string().min(1),
	source: z.string(),
	author: z.string().optional(),
	title: z.string(),
	caption: z.string(),
	createdAt: z.string(),
	// How many pictures are kept beside the file, for drafts made from photos
	photos: z.number().int().positive().optional(),
	// How each photo is shown and read; none (drafts from before this existed) means as it was taken
	views: z.array(z.object({ clean: z.boolean(), turn: z.number().int().min(0).max(3) })).optional(),
	// Whether a picture of the dish is kept beside the file
	picture: z.boolean().optional(),
	// The photo the picture was cut from; an Instagram post brings its own
	pictureFrom: z.number().int().positive().optional(),
});

const DraftFileSchema = z.object({ drafts: z.array(DraftSchema) });

export type RecipeDraft = z.infer<typeof DraftSchema>;

const MAX_DRAFTS = 100;

export const MAX_PHOTOS = 4;
// The app shrinks pictures before sending them; Claude also refuses much larger tool results
export const MAX_PHOTO_BYTES = 1024 * 1024;

function dataDir(): string {
	return process.env.RUOKA_DATA_DIR ?? join(homedir(), ".mcp-ruoka");
}

function draftFile(): string {
	return join(dataDir(), "drafts.json");
}

function photoFile(draft: RecipeDraft, photo: number): string {
	return join(dataDir(), "draft-photos", `${draft.id}-${photo}.jpg`);
}

// The photo as shown, beside the original: that is kept to go back to, and to cut the dish from
function viewFile(draft: RecipeDraft, photo: number): string {
	return join(dataDir(), "draft-photos", `${draft.id}-${photo}-view.jpg`);
}

function pictureFile(draft: RecipeDraft): string {
	return join(dataDir(), "draft-photos", `${draft.id}-dish.jpg`);
}

const AS_TAKEN: PhotoView = { clean: false, turn: 0 };

function viewOf(draft: RecipeDraft, photo: number): PhotoView {
	return draft.views?.[photo - 1] ?? AS_TAKEN;
}

function hasPhoto(draft: RecipeDraft | undefined, photo: number): draft is RecipeDraft {
	return Number.isInteger(photo) && photo >= 1 && photo <= (draft?.photos ?? 0);
}

async function removePhotos(draft: RecipeDraft): Promise<void> {
	for (let n = 1; n <= (draft.photos ?? 0); n++) {
		await rm(photoFile(draft, n), { force: true });
		await rm(viewFile(draft, n), { force: true });
	}
	await rm(pictureFile(draft), { force: true });
}

async function readDrafts(): Promise<RecipeDraft[]> {
	let text: string;
	try {
		text = await readFile(draftFile(), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	return DraftFileSchema.parse(JSON.parse(text)).drafts;
}

async function writeDrafts(drafts: RecipeDraft[]): Promise<void> {
	const file = draftFile();
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(`${file}.tmp`, JSON.stringify({ drafts }, null, 2));
	await rename(`${file}.tmp`, file);
}

// The oldest drafts give way rather than the file growing without end
async function append(drafts: RecipeDraft[], draft: RecipeDraft): Promise<void> {
	const all = [...drafts, draft];
	await writeDrafts(all.slice(-MAX_DRAFTS));
	for (const dropped of all.slice(0, -MAX_DRAFTS)) await removePhotos(dropped);
}

let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task);
	queue = run.catch(() => undefined);
	return run;
}

export function listDrafts(): Promise<RecipeDraft[]> {
	return exclusive(readDrafts);
}

// Sharing the same post twice keeps the first draft
export function addInstagramDraft(
	post: InstagramPost,
	picture: Uint8Array | null = null,
	now = new Date(),
): Promise<{ draft: RecipeDraft; existed: boolean }> {
	return exclusive(async () => {
		const drafts = await readDrafts();
		const existing = drafts.find((d) => d.source === post.source);
		if (existing) return { draft: existing, existed: true };
		const code = /\/p\/([\w-]+)\//.exec(post.source)?.[1] ?? String(now.getTime());
		const draft: RecipeDraft = {
			id: `instagram-${code}`,
			source: post.source,
			...(post.author && { author: post.author }),
			title: post.title,
			caption: post.lines.join("\n"),
			createdAt: now.toISOString(),
			...(picture && { picture: true }),
		};
		if (picture) {
			await mkdir(join(dataDir(), "draft-photos"), { recursive: true });
			await writeFile(pictureFile(draft), picture);
		}
		await append(drafts, draft);
		return { draft, existed: false };
	});
}

export class PhotoError extends Error {}

// One recipe, on up to MAX_PHOTOS pictures (both pages of a book, front and back of a card)
export async function addPhotoDraft(photos: Uint8Array[], now = new Date()): Promise<RecipeDraft> {
	if (photos.length === 0 || photos.length > MAX_PHOTOS) {
		throw new PhotoError(`Send 1 to ${MAX_PHOTOS} photos of one recipe`);
	}
	if (!photos.every(isJpeg)) throw new PhotoError("Only JPEG photos can be added");
	if (photos.some((p) => p.length > MAX_PHOTO_BYTES)) throw new PhotoError("A photo is too large");
	const cleaned: Array<Uint8Array | null> = [];
	for (const photo of photos) {
		cleaned.push(await processPhoto({ op: "page", view: { clean: true, turn: 0 } }, photo));
	}
	// Two results from one photo: a page to read, and the dish on it as the recipe's picture
	let dish: { bytes: Uint8Array; from: number } | undefined;
	for (const [i, photo] of photos.entries()) {
		const bytes = await processPhoto({ op: "findDish", turn: 0 }, photo);
		if (!bytes) continue;
		dish = { bytes, from: i + 1 };
		break;
	}
	return exclusive(async () => {
		const draft: RecipeDraft = {
			id: `photo-${crypto.randomUUID()}`,
			source: "photo",
			title: "Recipe photo",
			caption: "",
			createdAt: now.toISOString(),
			photos: photos.length,
			views: cleaned.map((page) => ({ clean: page !== null, turn: 0 })),
			...(dish && { picture: true, pictureFrom: dish.from }),
		};
		await mkdir(join(dataDir(), "draft-photos"), { recursive: true });
		for (const [i, bytes] of photos.entries()) await writeFile(photoFile(draft, i + 1), bytes);
		for (const [i, page] of cleaned.entries()) {
			if (page) await writeFile(viewFile(draft, i + 1), page);
		}
		if (dish) await writeFile(pictureFile(draft), dish.bytes);
		await append(await readDrafts(), draft);
		return draft;
	});
}

export function readDraftPhoto(id: string, photo: number): Promise<Uint8Array | undefined> {
	return exclusive(async () => {
		const draft = (await readDrafts()).find((d) => d.id === id);
		if (!hasPhoto(draft, photo)) return undefined;
		const { clean, turn } = viewOf(draft, photo);
		const file = clean || turn ? viewFile(draft, photo) : photoFile(draft, photo);
		return new Uint8Array(await readFile(file));
	});
}

// Shows a photo cleaned or as taken, and turned. The new view is always made from the original, so
// turning back and forth never wears the picture down.
export function setDraftPhotoView(
	id: string,
	photo: number,
	view: PhotoView,
): Promise<RecipeDraft | undefined> {
	return exclusive(async () => {
		const drafts = await readDrafts();
		const index = drafts.findIndex((d) => d.id === id);
		const draft = drafts[index];
		if (!hasPhoto(draft, photo)) return undefined;
		if (view.clean || view.turn) {
			const original = new Uint8Array(await readFile(photoFile(draft, photo)));
			const page = await processPhoto({ op: "page", view }, original);
			if (!page) throw new PhotoError("That photo could not be changed");
			await writeFile(`${viewFile(draft, photo)}.tmp`, page);
			await rename(`${viewFile(draft, photo)}.tmp`, viewFile(draft, photo));
		}
		if (draft.pictureFrom === photo && view.turn !== viewOf(draft, photo).turn) {
			const original = new Uint8Array(await readFile(photoFile(draft, photo)));
			const dish = await processPhoto({ op: "findDish", turn: view.turn }, original);
			if (dish) await writeFile(pictureFile(draft), dish);
		}
		const views = Array.from({ length: draft.photos ?? 0 }, (_, i) =>
			i === photo - 1 ? view : viewOf(draft, i + 1),
		);
		const updated: RecipeDraft = { ...draft, views };
		drafts[index] = updated;
		await writeDrafts(drafts);
		return updated;
	});
}

// The dish on a photographed page. The box is a part of the page as shown, but it is cut from the
// original, in natural colours: making paper white spoils a photo of food.
export async function cutDishPhoto(
	id: string,
	photo: number,
	box: DishBox,
): Promise<Uint8Array | null> {
	const found = await exclusive(async () => {
		const draft = (await readDrafts()).find((d) => d.id === id);
		if (!hasPhoto(draft, photo)) return undefined;
		const original = new Uint8Array(await readFile(photoFile(draft, photo)));
		return { original, view: viewOf(draft, photo) };
	});
	return found ? processPhoto({ op: "dish", view: found.view, box }, found.original) : null;
}

export function readDraftPicture(id: string): Promise<Uint8Array | undefined> {
	return exclusive(async () => {
		const draft = (await readDrafts()).find((d) => d.id === id);
		if (!draft?.picture) return undefined;
		const bytes = new Uint8Array(await readFile(pictureFile(draft)));
		return isPicture(bytes) ? bytes : undefined;
	});
}

export function deleteDraft(id: string): Promise<RecipeDraft | undefined> {
	return exclusive(async () => {
		const drafts = await readDrafts();
		const found = drafts.find((d) => d.id === id);
		if (found) {
			await writeDrafts(drafts.filter((d) => d.id !== id));
			await removePhotos(found);
		}
		return found;
	});
}
