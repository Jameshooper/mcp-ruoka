import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { matchRecipe } from "../offer-match.ts";
import { currentOffers, type ShopOffers } from "../offers.ts";
import { listRecipes } from "../recipe-book.ts";
import type { ShopOffer } from "../types.ts";

// Under the ~60s limit MCP clients commonly apply; the first read of the day takes about 20
const WAIT_MS = 45_000;
const MAX_RECIPES = 30;
// A K-Citymarket alone has about a thousand offers
const MAX_PER_CATEGORY = 15;

const euro = (value: number) => `${value.toFixed(2)} €`;

// One line per offer: the list is long and stays in the conversation
export function offerLine(offer: ShopOffer): string {
	const per = offer.perKg ? "/kg" : "";
	const bundle = offer.multiBuy;
	const price = bundle
		? `${bundle.quantity} for ${euro(bundle.price)}`
		: offer.price === null
			? "price not listed"
			: `${euro(offer.price)}${per}`;
	return [
		offer.name,
		price,
		offer.savingPercent ? `-${offer.savingPercent}%` : "",
		offer.details,
		offer.needsApp ? `needs the ${offer.needsApp} app` : "",
		offer.needsCard ? `needs the ${offer.needsCard} card` : "",
		offer.validFrom ? `from ${offer.validFrom}` : "",
		offer.validUntil ? `until ${offer.validUntil}` : "",
	]
		.filter(Boolean)
		.join(", ");
}

async function readyOffers() {
	const deadline = Date.now() + WAIT_MS;
	let shops = currentOffers();
	while (shops.some((shop) => shop.status === "loading") && Date.now() < deadline) {
		await Bun.sleep(500);
		shops = currentOffers();
	}
	return shops;
}

export function shopSummary({ name, status, error, offers }: ShopOffers) {
	const byCategory = new Map<string, ShopOffer[]>();
	for (const offer of offers) {
		byCategory.set(offer.category, [...(byCategory.get(offer.category) ?? []), offer]);
	}
	const groups = [...byCategory].map(
		([category, group]) =>
			[
				category,
				group.toSorted((a, b) => (b.savingPercent ?? 0) - (a.savingPercent ?? 0)),
			] as const,
	);
	const hidden = groups.filter(([, group]) => group.length > MAX_PER_CATEGORY);
	return {
		name,
		status,
		...(error && { error }),
		offers: Object.fromEntries(
			groups.map(([category, group]) => [
				category,
				group.slice(0, MAX_PER_CATEGORY).map(offerLine),
			]),
		),
		...(hidden.length > 0 && {
			smallerSavingsNotListed: Object.fromEntries(
				hidden.map(([category, group]) => [category, group.length - MAX_PER_CATEGORY]),
			),
		}),
	};
}

export function registerOffersTool(server: McpServer): void {
	server.registerTool(
		"list_offers",
		{
			description:
				"List the food on offer now and in the coming days at the user's default store, Lidl and, when set up, a K-store (its Plussa card offers only), and the saved recipes that use it, best first. Call this BEFORE choosing dishes for a meal plan or suggesting a recipe, and prefer dishes whose main ingredients are on offer, as long as the plan stays balanced and varied. Each shop shows its 15 biggest savings per category; search_products shows the offer on any other food. Check the dates: the offer must be valid on the day of shopping. Then price as usual at the default store with plan_meals or find_recipe_ingredients, whose prices already include that store's offers. So let the default store's offers shape the menu most; name a worthwhile Lidl or K-store offer as a tip with its price, never in the totals. Offers are NOT checked for allergens: pricing with avoidAllergens does that for the store, and for Lidl and K-stores tell the user to check the label. Tell the user which offers shaped the menu.",
			annotations: { readOnlyHint: true, openWorldHint: true },
			inputSchema: z.object({
				onlyReduced: z
					.boolean()
					.optional()
					.default(true)
					.describe(
						"Leave out products Lidl advertises without a lower price than usual (default: true)",
					),
			}),
		},
		async ({ onlyReduced }) => {
			const shops = (await readyOffers()).map((shop) => ({
				...shop,
				offers: shop.offers.filter((o) => !o.middleAisle && (!onlyReduced || o.savingPercent)),
			}));
			const recipes = (await listRecipes())
				.map((recipe) => ({ recipe, found: matchRecipe(recipe, shops) }))
				.filter(({ found }) => found.offers.length > 0)
				.sort((a, b) => b.found.score - a.found.score);
			const answer = {
				shops: shops.map(shopSummary),
				...(shops.some((shop) => shop.status === "loading") && {
					note: "A shop is still being read: call again in half a minute.",
				}),
				recipesUsingOffers: recipes.slice(0, MAX_RECIPES).map(({ recipe, found }) => ({
					id: recipe.id,
					name: recipe.name,
					rating: recipe.rating ?? null,
					protein: recipe.protein ?? null,
					onOffer: found.offers.map(
						({ ingredient, shopName, offer }) => `${ingredient} (${shopName}): ${offerLine(offer)}`,
					),
				})),
				...(recipes.length > MAX_RECIPES && {
					moreRecipes: recipes.length - MAX_RECIPES,
				}),
			};
			return { content: [{ type: "text" as const, text: JSON.stringify(answer) }] };
		},
	);
}
