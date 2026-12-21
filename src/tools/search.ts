import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { isAvoidedBrand } from "../brands.ts";
import * as alko from "../browser/alko.ts";
import * as kRuoka from "../browser/k-ruoka.ts";
import * as sKaupat from "../browser/s-kaupat.ts";
import { logger } from "../logger.ts";
import { AvoidBrandsSchema } from "../schemas.ts";
import type { Chain, SearchResult } from "../types.ts";

export function runSearch(
	chain: Chain,
	query: string,
	storeId: string | undefined,
	limit: number,
): Promise<SearchResult> {
	switch (chain) {
		case "k-ruoka":
			return kRuoka.searchProducts(query, storeId ?? "", limit);
		case "s-kaupat":
			return sKaupat.searchProducts(query, storeId ?? "", limit);
		case "alko":
			return alko.searchProducts(query, storeId, limit);
	}
}

export function registerSearchTool(server: McpServer): void {
	server.registerTool(
		"search_products",
		{
			description:
				"Search for products. Supports K-Ruoka (k-ruoka.fi), S-Kaupat (s-kaupat.fi), and Alko (alko.fi). Requires chain from get_stores. storeId is required for K-Ruoka and S-Kaupat, optional for Alko (national catalog). S-Kaupat and K-Ruoka products on offer carry `offer` (normal price, end date, or a bundle deal such as 2 for 3 €; `price` is already the offer price). `soldByWeight` means the price is per kg and any amount can be bought.",
			annotations: { readOnlyHint: true, openWorldHint: true },
			inputSchema: z.object({
				query: z
					.string()
					.min(1)
					.max(200)
					.describe("Search query (e.g., 'maito', 'leipä', 'punaviini')"),
				storeId: z
					.string()
					.max(64)
					.optional()
					.describe(
						"Store ID from get_stores. Required for k-ruoka and s-kaupat. Optional for alko (filters to products available at that store).",
					),
				chain: z.enum(["k-ruoka", "s-kaupat", "alko"]).describe("Which chain to search"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.default(10)
					.describe("Maximum number of results to return (default: 10, max: 50)"),
				avoidBrands: AvoidBrandsSchema,
			}),
		},
		async ({ query, storeId, chain, limit, avoidBrands = [] }) => {
			try {
				if ((chain === "k-ruoka" || chain === "s-kaupat") && !storeId) {
					return {
						content: [
							{
								type: "text" as const,
								text: `storeId is required for ${chain}. Call get_stores first to get a valid storeId.`,
							},
						],
						isError: true,
					};
				}

				const found = await runSearch(chain, query, storeId, limit);
				const result = {
					...found,
					products: found.products.filter((p) => !isAvoidedBrand(p, avoidBrands)),
				};

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(result, null, 2),
						},
					],
				};
			} catch (error) {
				logger.error({ err: error, chain, query, storeId }, "Product search failed");
				return {
					content: [
						{
							type: "text" as const,
							text: `Error searching products: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					isError: true,
				};
			}
		},
	);
}
