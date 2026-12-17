import type { Prisma } from "../../generated/prisma/client";

/**
 * Products a shopper may be shown in a carousel: not hidden by an admin and in stock.
 * Matches the storefront listing (isActive) and checkout (isActive + stock). Every carousel
 * endpoint uses this, so hidden or sold-out products never reach the page, whatever ids the
 * browser sends.
 */
export const SHOP_VISIBLE = { isActive: true, stock: { gt: 0 } } satisfies Prisma.ProductWhereInput;

/** Most ids one carousel request may ask for (history is capped at 20 items). */
export const MAX_CAROUSEL_IDS = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads `ids` from a query string (comma-separated, or repeated). Keeps well-formed ids only,
 * first occurrence wins. Returns null when more than MAX_CAROUSEL_IDS are asked for.
 */
export const parseIdList = (raw: unknown): string[] | null => {
	const parts = (Array.isArray(raw) ? raw : [raw])
		.filter((value): value is string => typeof value === "string")
		.flatMap((value) => value.split(","))
		.map((value) => value.trim())
		.filter(Boolean);
	if (parts.length > MAX_CAROUSEL_IDS) return null;
	return [...new Set(parts.filter((id) => UUID.test(id)))];
};
