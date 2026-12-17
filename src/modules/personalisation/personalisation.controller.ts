import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { logSafeFailure } from "./safe-log";
import { getCurrentFlashSale } from "../flash-sales/flash-sale.service";
import { mapProduct } from "../products/product.controller";
import { SHOP_VISIBLE } from "../products/product-visibility";
import { basedOnSearch, categoriesOfProducts, popularPicks, recommended } from "../products/product-suggestions";
import { ActivityKind } from "../../generated/prisma/client";
import {
	clearHistory,
	entryKey,
	getSettings,
	hasConsent,
	MAX_ACTIVITY,
	recentViewIds,
	sanitiseEntries,
	saveActivity,
	setConsent,
	shopperHistory,
} from "./personalisation.service";

// Routes under /api/user, all behind authenticate. Errors are generic; details go to the log.

const SETTINGS_FAILED = "We couldn't update your personalisation settings right now. Please try again.";
const HISTORY_FAILED = "We couldn't load your history right now.";
const SUGGESTIONS_FAILED = "We couldn't load these products right now.";
const NO_CONSENT = "Turn on personalisation to keep a history.";

const userIdOf = (req: Request) => req.user?.id;
const unauthorised = (res: Response) => res.status(401).json({ success: false, message: "Please sign in." });

const logFailure = (what: string, error: unknown) => logSafeFailure(`Personalisation ${what}`, error);

/** Records one entry of a kind for the signed-in shopper. Invalid input gets `invalid`. */
const recordOne = (kind: ActivityKind, read: (body: any) => unknown, invalid: { status: number; message?: string }) =>
	async (req: Request, res: Response) => {
		const userId = userIdOf(req);
		if (!userId) return unauthorised(res);
		const key = entryKey(kind, read(req.body));
		if (!key) {
			return invalid.status === 204 ? res.status(204).end() : res.status(invalid.status).json({ success: false, message: invalid.message });
		}
		try {
			if (!(await hasConsent(userId))) return res.status(403).json({ success: false, message: NO_CONSENT });
			await saveActivity(userId, kind, [{ key, at: new Date() }]);
			return res.status(204).end();
		} catch (error) {
			logFailure(`record ${kind.toLowerCase()}`, error);
			return res.status(500).json({ success: false, message: SETTINGS_FAILED });
		}
	};

/** GET /api/user/personalisation */
export const getPersonalisation = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		return res.status(200).json({ success: true, data: await getSettings(userId) });
	} catch (error) {
		logFailure("get", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};

/** PUT /api/user/personalisation { consent: boolean }. Off also deletes the history. */
export const updatePersonalisation = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	const consent = req.body?.consent;
	if (typeof consent !== "boolean") {
		return res.status(400).json({ success: false, message: "Choose on or off." });
	}
	try {
		return res.status(200).json({ success: true, data: await setConsent(userId, consent) });
	} catch (error) {
		logFailure("update", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};

/** POST /api/user/activity/views { productId } */
export const recordProductView = recordOne(ActivityKind.VIEW, (body) => ({ id: body?.productId }), { status: 400, message: "Unknown product." });

/** POST /api/user/activity/categories { categoryId } */
export const recordCategoryVisit = recordOne(ActivityKind.CATEGORY, (body) => ({ id: body?.categoryId }), { status: 400, message: "Unknown category." });

/**
 * POST /api/user/activity/searches { term }. A term that might be personal (email address,
 * phone-length number) or is too short is accepted with 204 and simply not stored.
 */
export const recordSearch = recordOne(ActivityKind.SEARCH, (body) => ({ term: body?.term }), { status: 204 });

/**
 * POST /api/user/activity/merge { views?, searches?, categories? }: this device's history, after
 * sign-in. Views and categories are [{ id, at }], searches [{ term, at }]; at most 20 of each.
 */
export const mergeActivity = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	const lists: [ActivityKind, unknown][] = [
		[ActivityKind.VIEW, req.body?.views],
		[ActivityKind.SEARCH, req.body?.searches],
		[ActivityKind.CATEGORY, req.body?.categories],
	];
	const cleaned = lists.map(([kind, raw]) => [kind, raw === undefined ? [] : sanitiseEntries(kind, raw)] as const);
	if (cleaned.some(([, entries]) => entries === null)) {
		return res.status(400).json({ success: false, message: `Send at most ${MAX_ACTIVITY} items of each kind.` });
	}
	try {
		if (!(await hasConsent(userId))) return res.status(403).json({ success: false, message: NO_CONSENT });
		for (const [kind, entries] of cleaned) await saveActivity(userId, kind, entries!);
		return res.status(204).end();
	} catch (error) {
		logFailure("merge", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};

/** GET /api/user/activity/based-on-search: from the account's searches and categories. Empty without consent. */
export const getBasedOnSearchForUser = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		const history = await shopperHistory(userId);
		if (!history) return res.status(200).json({ success: true, data: [] });
		const data = await basedOnSearch({ terms: history.searchTerms, categoryIds: history.categoryIds, exclude: history.viewedIds });
		return res.status(200).json({ success: true, data });
	} catch (error) {
		logFailure("based on search", error);
		return res.status(500).json({ success: false, message: SUGGESTIONS_FAILED });
	}
};

/**
 * GET /api/user/activity/recommended: top rated in the shopper's categories (from views, browsed
 * categories, wishlist and past orders), leaving out the cart and anything bought. Without
 * consent this is "Popular picks" and reads no personal data at all.
 */
export const getRecommendedForUser = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		const history = await shopperHistory(userId);
		if (!history) return res.status(200).json({ success: true, personalised: false, data: await popularPicks() });

		const [wishlist, bought, cart] = await Promise.all([
			prisma.wishlistItem.findMany({ where: { userId }, select: { productId: true }, take: 50 }),
			prisma.orderItem.findMany({
				where: { order: { userId, status: { not: "CANCELLED" } }, productId: { not: null } },
				select: { productId: true },
				take: 100,
			}),
			prisma.cartItem.findMany({ where: { cart: { userId } }, select: { productId: true } }),
		]);
		const boughtIds = bought.map((row) => row.productId!);
		const categoryIds = [
			...new Set([
				...history.categoryIds,
				...(await categoriesOfProducts([...history.viewedIds, ...wishlist.map((row) => row.productId), ...boughtIds])),
			]),
		];
		const result = await recommended({ categoryIds, exclude: [...new Set([...boughtIds, ...cart.map((row) => row.productId)])] });
		return res.status(200).json({ success: true, ...result });
	} catch (error) {
		logFailure("recommended", error);
		return res.status(500).json({ success: false, message: SUGGESTIONS_FAILED });
	}
};

/** GET /api/user/activity/recently-viewed: visible, in-stock products, newest first, priced like checkout. */
export const getRecentlyViewedForUser = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		const ids = await recentViewIds(userId);
		if (ids.length === 0) return res.status(200).json({ success: true, data: [] });
		const [products, flashSale] = await Promise.all([
			prisma.product.findMany({ where: { ...SHOP_VISIBLE, id: { in: ids } }, include: { category: { include: { parent: true } } } }),
			getCurrentFlashSale(),
		]);
		const byId = new Map(products.map((product) => [product.id, product]));
		const ordered = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
		return res.status(200).json({ success: true, data: ordered.map((product) => mapProduct(product, flashSale)) });
	} catch (error) {
		logFailure("recently viewed", error);
		return res.status(500).json({ success: false, message: HISTORY_FAILED });
	}
};

/** DELETE /api/user/activity: clears the shopper's own history (no re-auth, by decision). */
export const clearActivity = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		await clearHistory(userId);
		return res.status(200).json({ success: true, message: "History cleared." });
	} catch (error) {
		logFailure("clear", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};
