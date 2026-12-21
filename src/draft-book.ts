import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import type { InstagramPost } from "./instagram.ts";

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

async function removePhotos(draft: RecipeDraft): Promise<void> {
	for (let n = 1; n <= (draft.photos ?? 0); n++) await rm(photoFile(draft, n), { force: true });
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
		};
		await append(drafts, draft);
		return { draft, existed: false };
	});
}

export class PhotoError extends Error {}

export function isJpeg(bytes: Uint8Array): boolean {
	return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

// One recipe, on up to MAX_PHOTOS pictures (both pages of a book, front and back of a card)
export function addPhotoDraft(photos: Uint8Array[], now = new Date()): Promise<RecipeDraft> {
	if (photos.length === 0 || photos.length > MAX_PHOTOS) {
		throw new PhotoError(`Send 1 to ${MAX_PHOTOS} photos of one recipe`);
	}
	if (!photos.every(isJpeg)) throw new PhotoError("Only JPEG photos can be added");
	if (photos.some((p) => p.length > MAX_PHOTO_BYTES)) throw new PhotoError("A photo is too large");
	return exclusive(async () => {
		const draft: RecipeDraft = {
			id: `photo-${crypto.randomUUID()}`,
			source: "photo",
			title: "Recipe photo",
			caption: "",
			createdAt: now.toISOString(),
			photos: photos.length,
		};
		await mkdir(join(dataDir(), "draft-photos"), { recursive: true });
		for (const [i, bytes] of photos.entries()) await writeFile(photoFile(draft, i + 1), bytes);
		await append(await readDrafts(), draft);
		return draft;
	});
}

export function readDraftPhoto(id: string, photo: number): Promise<Uint8Array | undefined> {
	return exclusive(async () => {
		const draft = (await readDrafts()).find((d) => d.id === id);
		if (!draft || !Number.isInteger(photo) || photo < 1 || photo > (draft.photos ?? 0)) {
			return undefined;
		}
		return new Uint8Array(await readFile(photoFile(draft, photo)));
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
