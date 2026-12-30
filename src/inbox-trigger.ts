import { listDrafts } from "./draft-book.ts";
import { logger } from "./logger.ts";

// Starts the Claude cloud task that empties the inbox, so nothing has to poll an empty one.
// Only Claude's own address is accepted: the token must never be sent anywhere else.
const FIRE_URL_RE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[\w-]+\/fire$/;

// Each fire starts a new session, so posts shared one after another wait for the last of them
const QUIET_MS = 2 * 60_000;

let pending: ReturnType<typeof setTimeout> | undefined;
let fetchFn: typeof fetch = fetch;
let quietMs = QUIET_MS;

export function setInboxTriggerForTests(options: { fetchFn?: typeof fetch; quietMs?: number }) {
	clearTimeout(pending);
	pending = undefined;
	fetchFn = options.fetchFn ?? fetch;
	quietMs = options.quietMs ?? QUIET_MS;
}

function settings(): { url: string; token: string } | undefined {
	const url = process.env.RUOKA_ROUTINE_URL ?? "";
	const token = process.env.RUOKA_ROUTINE_TOKEN ?? "";
	if (!url || !token) return undefined;
	if (!FIRE_URL_RE.test(url)) {
		logger.warn("routine_url is not a Claude task's fire address; the inbox task was not started");
		return undefined;
	}
	return { url, token };
}

async function fire(url: string, token: string): Promise<void> {
	try {
		// Add to app may have emptied the inbox while we waited
		if ((await listDrafts()).length === 0) return;
		// Not retried: a second request would start a second session on the same drafts
		const response = await fetchFn(url, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01" },
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		if (response.ok) logger.info("Started the Claude inbox task");
		else logger.warn({ status: response.status }, "The Claude inbox task was not started");
	} catch (err) {
		logger.warn({ err }, "The Claude inbox task could not be reached");
	}
}

/** Call when something new lands in the inbox. True when Claude will be started for it. */
export function inboxChanged(): boolean {
	const set = settings();
	if (!set) return false;
	clearTimeout(pending);
	pending = setTimeout(() => void fire(set.url, set.token), quietMs);
	pending.unref?.();
	return true;
}
