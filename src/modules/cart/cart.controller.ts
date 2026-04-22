import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { getCurrentFlashSale, getProductPricing } from "../flash-sales/flash-sale.service";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

		const { product_id, quantity } = req.body;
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

		await prisma.$transaction(async (tx: any) => {
			const product = await tx.product.findUnique({ where: { id: product_id } });
			if (!product) {
				throw new Error("PRODUCT_NOT_FOUND");
			}

			const cart = await tx.cart.upsert({
				where: { userId },
				create: { userId },
				update: {},
			});

			const existingItem = await tx.cartItem.findUnique({
				where: {
					cartId_productId: { cartId: cart.id, productId: product_id },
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
						quantity: parsedQuantity,
					},
				});
			}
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

		const { product_id } = req.params;
		const { quantity } = req.body;
		if (!uuidRegex.test(product_id)) {
			return res.status(400).json({ message: "Invalid product_id" });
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

			const item = await tx.cartItem.findUnique({
				where: {
					cartId_productId: { cartId: cart.id, productId: product_id },
				},
			});
			if (!item) {
				throw new Error("CART_ITEM_NOT_FOUND");
			}

			const product = await tx.product.findUnique({ where: { id: product_id } });
			if (!product) {
				throw new Error("PRODUCT_NOT_FOUND");
			}
			if (product.stock < parsedQuantity) {
				throw new Error("INSUFFICIENT_STOCK");
			}

			await tx.cartItem.update({
				where: { id: item.id },
				data: { quantity: parsedQuantity },
			});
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

		const { product_id } = req.params;
		if (!uuidRegex.test(product_id)) {
			return res.status(400).json({ message: "Invalid product_id" });
		}

		const cart = await prisma.cart.findUnique({ where: { userId } });
		if (!cart) {
			return res.status(404).json({ message: "Cart not found" });
		}

		await prisma.cartItem.deleteMany({
			where: { cartId: cart.id, productId: product_id },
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
			await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
		}

		const response = await buildCartResponse(userId);
		return res.status(200).json(response);
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to clear cart" });
	}
};
