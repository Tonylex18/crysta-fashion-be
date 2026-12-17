import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { getCurrentFlashSale, getProductPricing } from "../flash-sales/flash-sale.service";
import { isShopperVisible, WITH_CATEGORY_AND_PARENT } from "../products/product-visibility";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Every change to the items moves Cart.updatedAt. A checkout records it when it is priced, and
// refuses to take payment if it has moved since, so changing the cart forces a re-price.
const touchCart = (db: any, cartId: string) => db.cart.update({ where: { id: cartId }, data: { updatedAt: new Date() } });

const buildCartResponse = async (userId: string) => {
	const cart = await prisma.cart.findUnique({
		where: { userId },
		include: {
			items: {
				include: {
					product: true,
				},
			},
		},
	});

	if (!cart) {
		return {
			cart_id: null,
			user_id: userId,
			items: [],
			items_subtotal_kobo: 0,
			updated_at: null,
		};
	}

	const flashSale = await getCurrentFlashSale();

	const items = cart.items
		.map((item: any) => {
			const product = item.product;
			if (!product) return null;
			const pricing = getProductPricing(product, flashSale);

			return {
				id: item.id,
				product_id: product.id,
				name: product.name,
				price_kobo: pricing.displayPriceKobo,
				original_price_kobo: pricing.basePriceKobo,
				compare_at_price_kobo:
					typeof pricing.displayCompareAtPrice === "number"
						? Math.round(pricing.displayCompareAtPrice * 100)
						: undefined,
				flash_sale_active: pricing.flashSaleActive,
				weight_grams: product.weightGrams || 0,
				is_fragile: Boolean(product.isFragile),
				is_oversize: Boolean(product.isOversize),
				selected_size: item.selectedSize ?? undefined,
				selected_color: item.selectedColor ?? undefined,
				image_url: product.imageUrl ?? undefined,
				quantity: item.quantity,
			};
		})
		.filter(Boolean) as Array<any>;

	const subtotal = items.reduce(
		(total: number, item: { price_kobo: number; quantity: number }) => total + item.price_kobo * item.quantity,
		0
	);

	return {
		cart_id: cart.id,
		user_id: cart.userId,
		items,
		items_subtotal_kobo: subtotal,
		updated_at: cart.updatedAt,
	};
};

export const getCart = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to fetch cart" });
	}
};

export const addCartItem = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { product_id, quantity, selected_size, selected_color } = req.body;
		if (!product_id || !quantity) {
			return res.status(400).json({ message: "product_id and quantity are required" });
		}

		if (!uuidRegex.test(product_id)) {
			return res.status(400).json({ message: "Invalid product_id" });
		}

		const parsedQuantity = Number(quantity);
		if (!Number.isInteger(parsedQuantity) || parsedQuantity < 1) {
			return res.status(400).json({ message: "Quantity must be a positive integer" });
		}

		const normalizedSelectedSize =
			typeof selected_size === "string" && selected_size.trim() ? selected_size.trim() : null;
		const normalizedSelectedColor =
			typeof selected_color === "string" && selected_color.trim() ? selected_color.trim() : null;

		await prisma.$transaction(async (tx: any) => {
			const product = await tx.product.findUnique({ where: { id: product_id }, include: WITH_CATEGORY_AND_PARENT });
			// Hidden products, or products in a hidden category, can't be bought: answer as if they don't exist.
			if (!product || !isShopperVisible(product)) {
				throw new Error("PRODUCT_NOT_FOUND");
			}

			const cart = await tx.cart.upsert({
				where: { userId },
				create: { userId },
				update: {},
			});

			const existingItem = await tx.cartItem.findFirst({
				where: {
					cartId: cart.id,
					productId: product_id,
					selectedSize: normalizedSelectedSize,
					selectedColor: normalizedSelectedColor,
				},
			});

			const newQuantity = existingItem ? existingItem.quantity + parsedQuantity : parsedQuantity;
			if (product.stock < newQuantity) {
				throw new Error("INSUFFICIENT_STOCK");
			}

			if (existingItem) {
				await tx.cartItem.update({
					where: { id: existingItem.id },
					data: { quantity: newQuantity },
				});
			} else {
				await tx.cartItem.create({
					data: {
						cartId: cart.id,
						productId: product_id,
						selectedSize: normalizedSelectedSize,
						selectedColor: normalizedSelectedColor,
						quantity: parsedQuantity,
					},
				});
			}
			await touchCart(tx, cart.id);
		});

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		if (error.message === "PRODUCT_NOT_FOUND") {
			return res.status(404).json({ message: "Product not found" });
		}
		if (error.message === "INSUFFICIENT_STOCK") {
			return res.status(400).json({ message: "Insufficient stock" });
		}
		return res.status(500).json({ message: error.message || "Failed to add item" });
	}
};

export const updateCartItem = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { item_id } = req.params;
		const { quantity } = req.body;
		if (!uuidRegex.test(item_id)) {
			return res.status(400).json({ message: "Invalid item_id" });
		}

		const parsedQuantity = Number(quantity);
		if (!Number.isInteger(parsedQuantity) || parsedQuantity < 1) {
			return res.status(400).json({ message: "Quantity must be a positive integer" });
		}

		await prisma.$transaction(async (tx: any) => {
			const cart = await tx.cart.findUnique({ where: { userId } });
			if (!cart) {
				throw new Error("CART_NOT_FOUND");
			}

			const item = await tx.cartItem.findFirst({ where: { id: item_id, cartId: cart.id } });
			if (!item) {
				throw new Error("CART_ITEM_NOT_FOUND");
			}

			const product = await tx.product.findUnique({ where: { id: item.productId }, include: WITH_CATEGORY_AND_PARENT });
			if (!product) {
				throw new Error("PRODUCT_NOT_FOUND");
			}
			if (!isShopperVisible(product)) {
				throw new Error("PRODUCT_UNAVAILABLE");
			}
			if (product.stock < parsedQuantity) {
				throw new Error("INSUFFICIENT_STOCK");
			}

			await tx.cartItem.update({
				where: { id: item.id },
				data: { quantity: parsedQuantity },
			});
			await touchCart(tx, cart.id);
		});

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		if (error.message === "CART_NOT_FOUND") {
			return res.status(404).json({ message: "Cart not found" });
		}
		if (error.message === "CART_ITEM_NOT_FOUND") {
			return res.status(404).json({ message: "Cart item not found" });
		}
		if (error.message === "PRODUCT_NOT_FOUND") {
			return res.status(404).json({ message: "Product not found" });
		}
		if (error.message === "PRODUCT_UNAVAILABLE") {
			return res.status(400).json({ message: "This product is no longer available. Remove it from your cart." });
		}
		if (error.message === "INSUFFICIENT_STOCK") {
			return res.status(400).json({ message: "Insufficient stock" });
		}
		return res.status(500).json({ message: error.message || "Failed to update cart item" });
	}
};

export const removeCartItem = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { item_id } = req.params;
		if (!uuidRegex.test(item_id)) {
			return res.status(400).json({ message: "Invalid item_id" });
		}

		const cart = await prisma.cart.findUnique({ where: { userId } });
		if (!cart) {
			return res.status(404).json({ message: "Cart not found" });
		}

		await prisma.$transaction(async (tx: any) => {
			const { count } = await tx.cartItem.deleteMany({
				where: { cartId: cart.id, id: item_id },
			});
			if (count > 0) await touchCart(tx, cart.id);
		});

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to remove cart item" });
	}
};

export const clearCart = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const cart = await prisma.cart.findUnique({ where: { userId } });
		if (cart) {
			await prisma.$transaction(async (tx: any) => {
				const { count } = await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
				if (count > 0) await touchCart(tx, cart.id);
			});
		}

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to clear cart" });
	}
};
