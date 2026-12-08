import { afterAll, expect, test } from "bun:test";
import * as z from "zod/v4";
import { launchTestBrowser } from "../test-browser.ts";
import { removeConsentBanner } from "./s-kaupat.ts";

// S-Kaupat's cookie overlay (both the old and the new container) covered the "Näytä lisää" button,
// so the click that reveals the store search query timed out and failed the whole S-Kaupat start-up

const browser = await launchTestBrowser();
const PAGE = `<!doctype html><body style="margin:0">
<button id="more" style="position:absolute;top:20px;left:20px" onclick="window.clicked=(window.clicked||0)+1">Näytä lisää</button>
<aside id="usercentrics-cmp-ui" style="position:fixed;inset:0;z-index:9;background:rgba(0,0,0,.5)"></aside>
<div id="usercentrics-root"></div>
</body>`;
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: () => new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
});

afterAll(async () => {
	server.stop(true);
	await browser?.close();
});

test.skipIf(!browser)("the consent overlay is removed so the button can be clicked", async () => {
	if (!browser) throw new Error("no browser");
	const page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${server.port}/`);
	const button = page.locator("button", { hasText: "Näytä lisää" });

	// the button is there, but with the overlay in place a real pointer click cannot get through
	expect(await button.isVisible()).toBe(true);
	const blocked = await button.click({ timeout: 500 }).then(
		() => "clicked",
		(err: unknown) => String(err),
	);
	expect(blocked).toContain("intercepts pointer events");

	await removeConsentBanner(page);
	const left = z
		.number()
		.parse(
			await page.evaluate(
				`document.querySelectorAll("#usercentrics-cmp-ui, #usercentrics-root").length`,
			),
		);
	expect(left).toBe(0);
	await button.click({ timeout: 2_000 });
	// and a click sent to the button itself works even if an overlay came back
	await page.evaluate(
		`document.body.insertAdjacentHTML("beforeend", '<aside id="usercentrics-cmp-ui" style="position:fixed;inset:0;z-index:9"></aside>')`,
	);
	await button.dispatchEvent("click");
	expect(z.number().parse(await page.evaluate("window.clicked"))).toBe(2);
	await page.close();
});
