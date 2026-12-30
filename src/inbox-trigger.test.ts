import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URL_OK = "https://api.anthropic.com/v1/claude_code/routines/trig_abc123/fire";
let dir = "";

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "inbox-trigger-"));
	process.env.RUOKA_DATA_DIR = dir;
});

afterAll(async () => {
	delete process.env.RUOKA_DATA_DIR;
	delete process.env.RUOKA_ROUTINE_URL;
	delete process.env.RUOKA_ROUTINE_TOKEN;
	const { setInboxTriggerForTests } = await import("./inbox-trigger.ts");
	setInboxTriggerForTests({});
	await rm(dir, { recursive: true, force: true });
});

test("posts shared together start the task once, and only at Claude's own address", async () => {
	const { inboxChanged, setInboxTriggerForTests } = await import("./inbox-trigger.ts");
	const { addInstagramDraft, deleteDraft } = await import("./draft-book.ts");
	const calls: Array<{ url: string; auth: string | null }> = [];
	const fake = Object.assign(
		async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), auth: new Headers(init?.headers).get("Authorization") });
			return new Response("{}");
		},
		{ preconnect: fetch.preconnect },
	);
	setInboxTriggerForTests({ fetchFn: fake, quietMs: 20 });

	delete process.env.RUOKA_ROUTINE_URL;
	delete process.env.RUOKA_ROUTINE_TOKEN;
	expect(inboxChanged()).toBe(false);

	process.env.RUOKA_ROUTINE_TOKEN = "secret";
	process.env.RUOKA_ROUTINE_URL = "https://example.com/v1/claude_code/routines/trig_abc123/fire";
	expect(inboxChanged()).toBe(false);

	process.env.RUOKA_ROUTINE_URL = URL_OK;
	const { draft } = await addInstagramDraft({
		source: "https://www.instagram.com/p/AAAAA1/",
		title: "Soup",
		lines: ["Soup"],
	});
	expect(inboxChanged()).toBe(true);
	expect(inboxChanged()).toBe(true);
	await Bun.sleep(100);
	expect(calls).toEqual([{ url: URL_OK, auth: "Bearer secret" }]);

	// Emptied before the wait ended, for example through Add to app
	expect(inboxChanged()).toBe(true);
	await deleteDraft(draft.id);
	await Bun.sleep(100);
	expect(calls).toHaveLength(1);
});
