import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";

// Pictures of dishes, each file named after its contents. The name is matched against a strict
// pattern, so one from an imported backup can never point outside the folder.

export const PictureIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const MAX_PICTURE_BYTES = 1024 * 1024;

function picturesDir(): string {
	return join(process.env.RUOKA_DATA_DIR ?? join(homedir(), ".mcp-ruoka"), "pictures");
}

const pictureFile = (id: string) => join(picturesDir(), `${id}.jpg`);

export function isJpeg(bytes: Uint8Array): boolean {
	return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export function isPicture(bytes: Uint8Array): boolean {
	return isJpeg(bytes) && bytes.length <= MAX_PICTURE_BYTES;
}

export function pictureId(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex").slice(0, 32);
}

export async function storePicture(bytes: Uint8Array): Promise<string> {
	if (!isPicture(bytes)) throw new Error("Not a JPEG picture of a sensible size");
	const id = pictureId(bytes);
	await mkdir(picturesDir(), { recursive: true });
	await writeFile(`${pictureFile(id)}.tmp`, bytes);
	await rename(`${pictureFile(id)}.tmp`, pictureFile(id));
	return id;
}

export async function readPicture(id: string): Promise<Uint8Array | undefined> {
	if (!PictureIdSchema.safeParse(id).success) return undefined;
	try {
		return new Uint8Array(await readFile(pictureFile(id)));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

// Two recipes can share a picture, so files go only once no recipe names them
export async function removeUnusedPictures(used: Set<string>): Promise<void> {
	const files = await readdir(picturesDir()).catch(() => []);
	for (const file of files) {
		if (!used.has(file.replace(/\.jpg$/, ""))) await rm(join(picturesDir(), file), { force: true });
	}
}
