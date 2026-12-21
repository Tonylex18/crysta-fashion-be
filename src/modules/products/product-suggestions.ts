import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { getCurrentFlashSale } from "../flash-sales/flash-sale.service";
import { mapProduct } from "./product.controller";
import { SHOP_VISIBLE, WITH_CATEGORY_AND_PARENT } from "./product-visibility";

// Rules-based homepage suggestions (no machine learning). Every list uses SHOP_VISIBLE (active,
// in stock, category shown) and checkout pricing via mapProduct.

export const SUGGESTION_LIMIT = 12;
/** Most search terms one suggestions request uses (the newest ones). */
export const MAX_SUGGESTION_TERMS = 5;

const RANKED: Prisma.ProductOrderByWithRelationInput[] = [
	{ featured: "desc" },
	{ ratingAverage: "desc" },
	{ ratingCount: "desc" },
	{ createdAt: "desc" },
];
const TOP_RATED: Prisma.ProductOrderByWithRelationInput[] = [{ ratingAverage: "desc" }, { ratingCount: "desc" }, { createdAt: "desc" }];

/** A category, or a top-level category's subcategories. */
const inCategories = (categoryIds: string[]): Prisma.ProductWhereInput => ({
	OR: [{ categoryId: { in: categoryIds } }, { category: { parentId: { in: categoryIds } } }],
});

type Row = Prisma.ProductGetPayload<{ include: typeof WITH_CATEGORY_AND_PARENT }>;

/** Fills up to `limit` from a sequence of queries, skipping excluded and already-picked products. */
const collect = async (steps: { where: Prisma.ProductWhereInput; orderBy: Prisma.ProductOrderByWithRelationInput[] }[], exclude: string[], limit: number) => {
	const picked: Row[] = [];
	const skip = new Set(exclude);
	for (const step of steps) {
		if (picked.length >= limit) break;
		const rows = await prisma.product.findMany({
			where: { AND: [SHOP_VISIBLE, step.where, { id: { notIn: [...skip] } }] },
			orderBy: step.orderBy,
			take: limit - picked.length,
			include: WITH_CATEGORY_AND_PARENT,
		});
		for (const row of rows) {
			skip.add(row.id);
			picked.push(row);
		}
	}
	return picked;
};

const priced = async (rows: Row[]) => {
	const flashSale = await getCurrentFlashSale();
	return rows.map((row) => mapProduct(row, flashSale));
};

/** A product whose name contains the term, or that has it as a tag. */
const matchesTerm = (term: string): Prisma.ProductWhereInput => ({
	OR: [{ name: { contains: term, mode: "insensitive" } }, { tags: { has: term } }],
});

/**
 * "Based on your search": products matching the newest search terms (name or tag), then
 * products from recently browsed categories. Already viewed products are left out. Empty when
 * there is no history.
 */
export const basedOnSearch = async (input: { terms: string[]; categoryIds: string[]; exclude: string[] }) => {
	const terms = input.terms.slice(0, MAX_SUGGESTION_TERMS);
	type Step = { where: Prisma.ProductWhereInput; orderBy: Prisma.ProductOrderByWithRelationInput[] };
	const steps: Step[] = terms.map((term) => ({ where: matchesTerm(term), orderBy: RANKED }));
	if (input.categoryIds.length > 0) steps.push({ where: inCategories(input.categoryIds), orderBy: RANKED });
	if (steps.length === 0) return [];
	return priced(await collect(steps, input.exclude, SUGGESTION_LIMIT));
};

/** "Popular picks": featured, then top rated. Uses no personal data. */
export const popularPicks = async () => priced(await collect([{ where: {}, orderBy: RANKED }], [], SUGGESTION_LIMIT));

/**
 * "Recommended for you": top-rated products in the shopper's categories, then featured and
 * top-rated products to fill the row. Excluded products (cart, bought) never show. With no
 * categories at all this is popular picks, reported as not personalised.
 */
export const recommended = async (input: { categoryIds: string[]; exclude: string[] }) => {
	if (input.categoryIds.length === 0) return { personalised: false, data: await popularPicks() };
	const rows = await collect(
		[
			{ where: inCategories(input.categoryIds), orderBy: TOP_RATED },
			{ where: {}, orderBy: RANKED },
		],
		input.exclude,
		SUGGESTION_LIMIT,
	);
	return { personalised: true, data: await priced(rows) };
};

/**
 * Categories of the shop products matching the newest search terms (a few per term), so a
 * shopper who has only searched still gets "Recommended for you".
 */
export const categoriesOfSearches = async (terms: string[]) => {
	const newest = terms.slice(0, MAX_SUGGESTION_TERMS);
	if (newest.length === 0) return [];
	const rows = await prisma.product.findMany({
		where: { AND: [SHOP_VISIBLE, { OR: newest.map(matchesTerm) }] },
		orderBy: RANKED,
		take: 4 * newest.length,
		select: { categoryId: true },
	});
	return [...new Set(rows.map((row) => row.categoryId).filter((id): id is string => Boolean(id)))];
};

/** Category ids of the given products (in order, without repeats). */
export const categoriesOfProducts = async (productIds: string[]) => {
	if (productIds.length === 0) return [];
	const rows = await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, categoryId: true } });
	const byId = new Map(rows.map((row) => [row.id, row.categoryId]));
	return [...new Set(productIds.map((id) => byId.get(id)).filter((id): id is string => Boolean(id)))];
};
