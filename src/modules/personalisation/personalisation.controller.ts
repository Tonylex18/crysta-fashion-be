import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import logger from "../../utils/logging";
import { getCurrentFlashSale } from "../flash-sales/flash-sale.service";
import { mapProduct } from "../products/product.controller";
import { SHOP_VISIBLE, UUID } from "../products/product-visibility";
import { clearHistory, hasConsent, MAX_ACTIVITY, recentViewIds, sanitiseViews, saveViews, setConsent } from "./personalisation.service";

// Routes under /api/user, all behind authenticate. Errors are generic; details go to the log.

const SETTINGS_FAILED = "We couldn't update your personalisation settings right now. Please try again.";
const HISTORY_FAILED = "We couldn't load your history right now.";
const NO_CONSENT = "Turn on personalisation to keep a history.";

const userIdOf = (req: Request) => req.user?.id;
const unauthorised = (res: Response) => res.status(401).json({ success: false, message: "Please sign in." });

const logFailure = (what: string, error: unknown) =>
	logger.errors.error(`Personalisation ${what} failed: ${(error as Error)?.message}`);

/** GET /api/user/personalisation */
export const getPersonalisation = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	try {
		const user = await prisma.user.findUnique({ where: { id: userId }, select: { personalisationConsentAt: true } });
		const consentedAt = user?.personalisationConsentAt ?? null;
		return res.status(200).json({ success: true, data: { consent: Boolean(consentedAt), consentedAt } });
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
		const consentedAt = await setConsent(userId, consent);
		return res.status(200).json({ success: true, data: { consent, consentedAt } });
	} catch (error) {
		logFailure("update", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};

/** POST /api/user/activity/views { productId } */
export const recordProductView = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	const productId = typeof req.body?.productId === "string" ? req.body.productId.trim().toLowerCase() : "";
	if (!UUID.test(productId)) {
		return res.status(400).json({ success: false, message: "Unknown product." });
	}
	try {
		if (!(await hasConsent(userId))) return res.status(403).json({ success: false, message: NO_CONSENT });
		await saveViews(userId, [{ id: productId, at: new Date() }]);
		return res.status(204).end();
	} catch (error) {
		logFailure("record view", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
	}
};

/** POST /api/user/activity/merge { views: [{ id, at }] }: this device's history, after sign-in. */
export const mergeProductViews = async (req: Request, res: Response) => {
	const userId = userIdOf(req);
	if (!userId) return unauthorised(res);
	const views = sanitiseViews(req.body?.views);
	if (views === null) {
		return res.status(400).json({ success: false, message: `Send at most ${MAX_ACTIVITY} items.` });
	}
	try {
		if (!(await hasConsent(userId))) return res.status(403).json({ success: false, message: NO_CONSENT });
		await saveViews(userId, views);
		return res.status(204).end();
	} catch (error) {
		logFailure("merge", error);
		return res.status(500).json({ success: false, message: SETTINGS_FAILED });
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
