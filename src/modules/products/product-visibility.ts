import type { Prisma } from "../../generated/prisma/client";

/**
 * A product's category must be active, and so must that category's parent (hiding a
 * top-level category hides its subcategories' products too). Products with no category pass.
 */
export const CATEGORY_VISIBLE = {
	OR: [
		{ categoryId: null },
		{ category: { isActive: true, OR: [{ parentId: null }, { parent: { isActive: true } }] } },
	],
} satisfies Prisma.ProductWhereInput;

/**
 * Products a shopper may see or buy: not hidden by an admin and not in a hidden category.
 * Used by the storefront listing, search, featured, top rated, category pages, the cart and
 * checkout. Admin views don't use it.
 */
export const SHOPPER_VISIBLE = { isActive: true, AND: [CATEGORY_VISIBLE] } satisfies Prisma.ProductWhereInput;

/**
 * Products a shopper may be shown in a carousel: visible as above and in stock. Every carousel
 * endpoint uses this, so hidden or sold-out products never reach the page, whatever ids the
 * browser sends.
 */
export const SHOP_VISIBLE = { ...SHOPPER_VISIBLE, stock: { gt: 0 } } satisfies Prisma.ProductWhereInput;

/** The include needed for isShopperVisible on a single product. */
export const WITH_CATEGORY_AND_PARENT = { category: { include: { parent: true } } } as const;

type CategoryState = { isActive: boolean; parentId: string | null; parent?: { isActive: boolean } | null } | null;

/**
 * The same rule as SHOPPER_VISIBLE for one product already loaded with
 * WITH_CATEGORY_AND_PARENT. Fails closed: a category whose parent wasn't loaded counts as hidden.
 */
export const isShopperVisible = (product: { isActive: boolean; categoryId: string | null; category?: CategoryState }) => {
	if (!product.isActive) return false;
	if (!product.categoryId) return true;
	const category = product.category;
	if (!category || !category.isActive) return false;
	return category.parentId ? category.parent?.isActive === true : true;
};

/** Most ids one carousel request may ask for (history is capped at 20 items). */
export const MAX_CAROUSEL_IDS = 20;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
