import { afterEach, expect, test } from "bun:test";
import { pricingStoreNote } from "./default-store.ts";

const { RUOKA_DEFAULT_STORE_ID: id, RUOKA_DEFAULT_STORE_NAME: name } = process.env;

function restore(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	restore("RUOKA_DEFAULT_STORE_ID", id);
	restore("RUOKA_DEFAULT_STORE_NAME", name);
});

test("the pricing tools name the main shop, when one is set", () => {
	process.env.RUOKA_DEFAULT_STORE_ID = "613756972";
	process.env.RUOKA_DEFAULT_STORE_NAME = "Prisma Linnainmaa";
	expect(pricingStoreNote()).toContain("Prisma Linnainmaa (chain s-kaupat, storeId 613756972)");
	delete process.env.RUOKA_DEFAULT_STORE_ID;
	expect(pricingStoreNote()).toBe("");
});
