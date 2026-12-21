import * as z from "zod/v4";
import { logger } from "../logger.ts";
import type { AllergenCheck, AllergenFlag } from "../types.ts";
import { fetchProductFields, isValidId, memoizedLookup } from "./s-kaupat-api.ts";

export interface AllergenDetails {
	status: "ok" | "unknown";
	allergens: Array<{ text: string; level: string | null }>;
	ingredients: string | null;
}

// Declared allergens and ingredient lists change with recipe updates, but not within a day
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SNIPPET = 200;
// Finnish and English precautionary phrasing found in ingredient texts
const MAY_CONTAIN_RE =
	/(voi|voivat|saattaa|saattavat) sisältää|pieniä määriä|jälkiä|may contain|traces/i;

// The sentence holding the match, so a "may contain ..." lead-in is not cut off
function sentenceAround(text: string, at: number, length: number): string {
	const before = text.lastIndexOf(". ", at);
	const start = before === -1 ? 0 : before + 2;
	const after = text.indexOf(". ", at + length);
	const end = after === -1 ? text.length : after + 1;
	const sentence = text.slice(start, end).trim();
	return sentence.length > MAX_SNIPPET ? `${sentence.slice(0, MAX_SNIPPET)}…` : sentence;
}

export const ALLERGEN_FIELDS =
	"allergens { allergenTypeText levelOfContainmentCode } ingredientStatement";

export const AllergenFieldsSchema = z.object({
	allergens: z
		.array(
			z.object({
				allergenTypeText: z.string().nullish(),
				levelOfContainmentCode: z.string().nullish(),
			}),
		)
		.nullish(),
	ingredientStatement: z.string().nullish(),
});

const ProductResponseSchema = z.object({
	data: z.object({
		product: AllergenFieldsSchema.extend({ ean: z.string(), storeId: z.string() }).nullable(),
	}),
});

const UNKNOWN: AllergenDetails = { status: "unknown", allergens: [], ingredients: null };

function toDetails(product: z.infer<typeof AllergenFieldsSchema>): AllergenDetails {
	return {
		status: "ok",
		allergens: (product.allergens ?? []).flatMap((a) =>
			a.allergenTypeText
				? [{ text: a.allergenTypeText, level: a.levelOfContainmentCode ?? null }]
				: [],
		),
		ingredients: product.ingredientStatement ?? null,
	};
}

async function resolveAllergens(ean: string, storeId: string): Promise<AllergenDetails> {
	try {
		const body = await fetchProductFields(ALLERGEN_FIELDS, ean, storeId);
		const parsed = ProductResponseSchema.safeParse(body);
		const product = parsed.success ? parsed.data.data.product : null;
		if (!product || product.ean !== ean || product.storeId !== storeId) {
			logger.warn({ ean, storeId, body }, "Unexpected allergen response");
			return UNKNOWN;
		}

		return toDetails(product);
	} catch (err) {
		logger.warn({ err, ean, storeId }, "Allergen lookup failed");
		return UNKNOWN;
	}
}

const lookup = memoizedLookup<AllergenDetails>(CACHE_TTL_MS, (d) => d.status === "ok");

// For a product read from a search at this store
export function primeProductAllergens(
	ean: string,
	storeId: string,
	raw: z.infer<typeof AllergenFieldsSchema>,
): void {
	lookup.prime(`${storeId}:${ean}`, toDetails(raw));
}

export function getProductAllergens(ean: string, storeId: string): Promise<AllergenDetails> {
	if (!isValidId(ean) || !isValidId(storeId)) return Promise.resolve(UNKNOWN);
	return lookup(`${storeId}:${ean}`, () => resolveAllergens(ean, storeId));
}

// Nutmeg and coconut carry "nut" in their names (muskottipähkinä, kookospähkinä) without being tree
// nuts or peanuts. Only the catch-all terms skip them: "kookos" or "cashewpähkin" match as written.
const GENERIC_NUT_TERM = /^(pähkin\p{L}*|nuts?)$/u;
const NOT_A_NUT = /^(muskotti|muskotin|kookos|nutmeg|coconut)/u;
const LETTER = /\p{L}/u;

function wordAround(text: string, at: number, length: number): string {
	let start = at;
	let end = at + length;
	while (start > 0 && LETTER.test(text[start - 1] ?? "")) start--;
	while (end < text.length && LETTER.test(text[end] ?? "")) end++;
	return text.slice(start, end);
}

// Every place the term stands in the text, so nutmeg early in a list cannot hide a real nut later
function findTerm(text: string, term: string): number[] {
	const lower = text.toLowerCase();
	const generic = GENERIC_NUT_TERM.test(term);
	const hits: number[] = [];
	for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
		if (generic && NOT_A_NUT.test(wordAround(lower, at, term.length))) continue;
		hits.push(at);
	}
	return hits;
}

// "no_match" only means none of the terms appear in what the store declares: it is not a
// guarantee of safety, since traces and undeclared ingredients are invisible here
export function matchAvoidTerms(details: AllergenDetails, terms: readonly string[]): AllergenCheck {
	if (details.status !== "ok") return { status: "unknown", flags: [] };

	const ingredients = details.ingredients?.normalize("NFC").trim();
	// Nothing declared at all is missing information, not a clean label
	if (details.allergens.length === 0 && !ingredients) {
		return {
			status: "unknown",
			flags: [],
			note: "The store lists no allergens or ingredients for this product: check the label",
		};
	}

	const normalized = [
		...new Set(terms.map((t) => t.normalize("NFC").trim().toLowerCase()).filter(Boolean)),
	];
	const flags: AllergenFlag[] = [];

	for (const term of normalized) {
		for (const allergen of details.allergens) {
			if (allergen.level === "FREE_FROM") continue;
			if (findTerm(allergen.text.normalize("NFC"), term).length > 0) {
				flags.push({
					term,
					source: "declared allergens",
					text: allergen.text,
					level: allergen.level,
					kind: allergen.level === "MAY_CONTAIN" ? "may_contain" : "contains",
				});
			}
		}

		if (!ingredients) continue;
		const mentions = findTerm(ingredients, term).map((at) => {
			const text = sentenceAround(ingredients, at, term.length);
			const kind = MAY_CONTAIN_RE.test(text) ? ("may_contain" as const) : ("contains" as const);
			return { text, kind };
		});
		// A trace warning must not mask the same nut as a real ingredient elsewhere in the text
		const worst = mentions.find((m) => m.kind === "contains") ?? mentions[0];
		if (worst) flags.push({ term, source: "ingredients", level: null, ...worst });
	}

	return { status: flags.length > 0 ? "flagged" : "no_match", flags };
}
