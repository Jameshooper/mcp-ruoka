import { isoDay } from "./browser/lidl.ts";
import { currentOffers, type ShopOffers } from "./offers.ts";
import type { Ingredient } from "./schemas.ts";
import type { ShopOffer } from "./types.ts";

// Which saved recipes use something that is on offer. Offers are compared by name with the
// ingredients' Finnish search terms, because searching the store for every ingredient of every
// recipe would take hundreds of requests a day and would leave Lidl out. The rules would rather
// miss an offer than claim a wrong one.

export interface IngredientOffer {
	ingredient: string;
	shop: string;
	shopName: string;
	offer: ShopOffer;
}

export interface RecipeOffers {
	offers: IngredientOffer[];
	// Grams used times percent saved, so salmon at half price outranks a few cheaper carrots
	score: number;
}

interface MatchableRecipe {
	id: string;
	ingredients: Ingredient[];
}

const NOT_INGREDIENTS = new Set(["Ready meals", "Sweets and snacks", "Drinks"]);
// Words in a search term that say nothing about which food it is
const FILLER =
	/^(kotimai(nen|sta)|suomalai(nen|sta)|maustamaton|tuore|luomu|irto|pakaste|suolaton|ruodoton|\W*\d.*|%)$/;
// "lohi" is also "lohifilee" and "porkkana" a "porkkanapussi", but "tomaatti" is not "tomaattipyree"
const CUT = /^(filee(t|pala|palat|suikale)?|pala|palat|kuutio|kuutiot|suikale|pussi)$/;
const VARIETY = /^(terttu|kirsikka|terttukirsikka|luumu|pihvi|varhais|täys|kevyt)$/;
// These make another product of a food, unless the recipe asks for that product
const PROCESSED = [
	"savu",
	"graav",
	"loimu",
	"marin",
	"maustet",
	"kypsä",
	"keitto",
	"salaatti",
	"jogurtti",
	"rahka",
	"kastike",
	"mehu",
	"sipsi",
	"pizza",
	"laatikko",
	"vuoka",
	"jäätelö",
	"dippi",
	"levite",
	"pyree",
	"murska",
	"kalkkuna",
	"herkku",
	"nakki",
];

function normalise(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[®™,.()!]/g, " ")
			// The shops name the same bird in several ways
			.replace(/(?<!\S)(kananpojan|broilerin|kanan|broileri|kana)(?=rinta|filee|paisti)/g, "kana ")
			.replace(/(?<!\S)(kananpojan|broilerin|kanan|broileri)(?!\S)/g, "kana")
			.replace(/file(?!e)/g, "filee")
	);
}

const words = (text: string): string[] =>
	normalise(text)
		.split(/\s+/)
		// The last part of "Jazzy-peruna" is what it is; the first is only a name
		.map((word) => (word.split("-").at(-1) ?? "").replace(/(?<=[aäeiou])t$/, ""))
		.filter(Boolean);

function sameFood(wanted: string, word: string): boolean {
	if (word === wanted) return true;
	if (word.startsWith(wanted) && CUT.test(word.slice(wanted.length))) return true;
	return word.endsWith(wanted) && VARIETY.test(word.slice(0, -wanted.length));
}

export function isOfferFor(finnish: readonly string[], offer: ShopOffer): boolean {
	if (offer.middleAisle || NOT_INGREDIENTS.has(offer.category)) return false;
	const name = normalise(offer.name);
	const nameWords = words(offer.name);
	return finnish.some((term) => {
		const wanted = words(term).filter((word) => !FILLER.test(word));
		if (wanted.length === 0) return false;
		const asked = normalise(term);
		if (PROCESSED.some((mark) => name.includes(mark) && !asked.includes(mark))) return false;
		return wanted.every((want) => nameWords.some((word) => sameFood(want, word)));
	});
}

const GRAMS: Record<NonNullable<Ingredient["quantity"]>["unit"], number> = {
	g: 1,
	ml: 1,
	kg: 1000,
	l: 1000,
	// A guess, only used to order recipes
	pcs: 100,
};

export function matchRecipe(recipe: MatchableRecipe, shops: readonly ShopOffers[]): RecipeOffers {
	const offers: IngredientOffer[] = [];
	let score = 0;
	for (const { english, finnish, pantry, quantity } of recipe.ingredients) {
		if (pantry) continue;
		let best = 0;
		for (const { shop, name, offers: onOffer } of shops) {
			const top = onOffer
				.filter((offer) => offer.savingPercent && isOfferFor(finnish, offer))
				.reduce<ShopOffer | null>(
					(a, b) => ((b.savingPercent ?? 0) > (a?.savingPercent ?? 0) ? b : a),
					null,
				);
			if (!top) continue;
			offers.push({ ingredient: english, shop, shopName: name, offer: top });
			best = Math.max(best, top.savingPercent ?? 0);
		}
		score += best * (quantity ? quantity.amount * GRAMS[quantity.unit] : 0);
	}
	return { offers, score: Math.round(score) };
}

const started = (offer: ShopOffer, day: string) => !offer.validFrom || offer.validFrom <= day;

// Offers that have not started are left out: the filter answers "what is cheap to cook today"
export function recipesOnOffer(
	recipes: readonly MatchableRecipe[],
	now = new Date(),
	shops = currentOffers(now),
): { shops: Omit<ShopOffers, "offers">[]; recipes: Record<string, RecipeOffers> } {
	const today = isoDay(now);
	const current = shops.map((shop) => ({
		...shop,
		offers: shop.offers.filter((offer) => started(offer, today)),
	}));
	const matched = recipes
		.map((recipe) => [recipe.id, matchRecipe(recipe, current)] as const)
		.filter(([, found]) => found.offers.length > 0);
	return {
		shops: shops.map(({ offers: _, ...shop }) => shop),
		recipes: Object.fromEntries(matched),
	};
}
