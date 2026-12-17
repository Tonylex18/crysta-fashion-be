import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import logger from "../../utils/logging";
import { getCurrentFlashSale, mapFlashSale } from "../flash-sales/flash-sale.service";
import { mapProduct } from "./product.controller";
import { MAX_CAROUSEL_IDS, parseIdList, SHOP_VISIBLE } from "./product-visibility";

// Carousel endpoints. Prices come from mapProduct, which uses the same getProductPricing and
// current flash sale as checkout, so a carousel price always matches what the cart charges.

const FAILED = "We couldn't load these products right now.";
const DEFAULT_PICKS = 12;

/**
 * GET /api/products/by-ids?ids=a,b,c (at most 20). Used by "Recently viewed": returns the
 * requested products that are still visible and in stock, in the order asked. Unknown,
 * hidden or sold-out ids are left out silently.
 */
export const getProductsByIds = async (req: Request, res: Response) => {
	const ids = parseIdList(req.query.ids);
	if (ids === null) {
		return res.status(400).json({ success: false, message: `Ask for at most ${MAX_CAROUSEL_IDS} products at a time.` });
	}
	if (ids.length === 0) {
		return res.status(200).json({ success: true, data: [] });
	}

	try {
		const [products, flashSale] = await Promise.all([
			prisma.product.findMany({
				where: { ...SHOP_VISIBLE, id: { in: ids } },
				include: { category: { include: { parent: true } } },
			}),
			getCurrentFlashSale(),
		]);
		const byId = new Map(products.map((product) => [product.id, product]));
		const ordered = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
		return res.status(200).json({ success: true, data: ordered.map((product) => mapProduct(product, flashSale)) });
	} catch (error: any) {
		logger.errors.error(`Carousel by-ids failed: ${error?.message}`);
		return res.status(500).json({ success: false, message: FAILED });
	}
};

/**
 * GET /api/products/flash-sale-picks?limit=12. While a flash sale is running, returns in-stock
 * products at the sale price: featured first, then best rated, then newest. With no sale
 * running, `active` is false and the list is empty.
 */
export const getFlashSalePicks = async (req: Request, res: Response) => {
	const requested = Number.parseInt(String(req.query.limit ?? DEFAULT_PICKS), 10);
	const limit = Number.isFinite(requested) ? Math.min(MAX_CAROUSEL_IDS, Math.max(1, requested)) : DEFAULT_PICKS;

	try {
		const flashSale = await getCurrentFlashSale();
		if (!flashSale) {
			return res.status(200).json({ success: true, active: false, flash_sale: null, data: [] });
		}
		const products = await prisma.product.findMany({
			where: SHOP_VISIBLE,
			include: { category: { include: { parent: true } } },
			orderBy: [{ featured: "desc" }, { ratingAverage: "desc" }, { ratingCount: "desc" }, { createdAt: "desc" }],
			take: limit,
		});
		return res.status(200).json({
			success: true,
			active: true,
			flash_sale: mapFlashSale(flashSale),
			data: products.map((product) => mapProduct(product, flashSale)),
		});
	} catch (error: any) {
		logger.errors.error(`Carousel flash-sale picks failed: ${error?.message}`);
		return res.status(500).json({ success: false, message: FAILED });
	}
};
