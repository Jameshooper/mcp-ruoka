import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { deleteDraft, listDrafts, MAX_PHOTO_BYTES } from "./draft-book.ts";
import { registerRecipeBookTools } from "./tools/recipe-book.ts";
import { handleUiRequest } from "./ui-server.ts";

let dir = "";
beforeEach(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = await mkdtemp(join(tmpdir(), "ruoka-photo-"));
	process.env.RUOKA_DATA_DIR = dir;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const jpeg = (...rest: number[]) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...rest]);
const send = (photos: string[], type = "application/json") =>
	handleUiRequest(
		new Request("http://x/api/drafts/photo", {
			method: "POST",
			headers: { "Content-Type": type },
			body: JSON.stringify({ photos }),
		}),
	);

test("photos wait in the inbox, can be seen again, and go when the draft goes", async () => {
	const pages = [jpeg(1), jpeg(2)];
	expect((await send(pages.map((p) => p.toString("base64")))).status).toBe(200);
	const [draft] = await listDrafts();
	expect(draft).toMatchObject({ source: "photo", photos: 2 });
	const url = `http://x/api/drafts/${draft?.id}/photos`;
	const second = await handleUiRequest(new Request(`${url}/2`));
	expect(second.headers.get("content-type")).toBe("image/jpeg");
	expect(Buffer.from(await second.arrayBuffer())).toEqual(jpeg(2));
	expect((await handleUiRequest(new Request(`${url}/3`))).status).toBe(404);

	await deleteDraft(draft?.id ?? "");
	expect(await readdir(join(dir, "draft-photos"))).toEqual([]);
});

test("anything but a few JPEG photos is refused and nothing is kept", async () => {
	const one = jpeg(1).toString("base64");
	const huge = Buffer.concat([jpeg(), Buffer.alloc(MAX_PHOTO_BYTES)]).toString("base64");
	expect((await send([Buffer.from("<svg/>").toString("base64")])).status).toBe(400);
	expect((await send([])).status).toBe(400);
	expect((await send([one, one, one, one, one])).status).toBe(400);
	expect((await send([huge])).status).toBe(400);
	expect((await send([one], "text/plain")).status).toBe(415);
	expect(await listDrafts()).toEqual([]);
});

test("Claude sees the photo as a picture", async () => {
	await send([jpeg(7).toString("base64")]);
	const [draft] = await listDrafts();
	const server = new McpServer({ name: "t", version: "1" });
	registerRecipeBookTools(server);
	const client = new Client({ name: "t", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	const see = (photo: number) =>
		client.callTool({ name: "get_recipe_draft_photo", arguments: { draft: draft?.id, photo } });
	expect((await see(1)).content).toEqual([
		{ type: "image", mimeType: "image/jpeg", data: jpeg(7).toString("base64") },
	]);
	expect((await see(2)).isError).toBe(true);
	await client.close();
});
