import { Request, Response } from "express";
import crypto from "crypto";
import { prisma } from "../../utils/prisma";
import { paystackService } from "./paystack.service";
import logger from "../../utils/logging";
import { OrderStatus, PaymentProvider, PaymentStatus, CheckoutStatus, RefundStatus } from "../../generated/prisma/client";
import { createAdminNotificationsForChannel } from "../notifications/admin-notification.service";
import { notifyLowStockProducts, sendOrderConfirmationEmail } from "../notifications/automation.service";

const verifyPaystackSignature = (rawBody: Buffer, signature: string | string[] | undefined) => {
	if (!signature) {
		return false;
	}

	const hash = crypto
		.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY as string)
		.update(rawBody)
		.digest("hex");

	return hash === signature;
};

const isRetryableError = (error: any) => {
	const code = error?.code;
	return code === "P2034" || code === "P2028"; // deadlock / transaction failed
};

const finalizeOrder = async (reference: string, paystackData: any) => {
	const execute = async () => {
			return await prisma.$transaction(async (tx: any) => {
			logger.general.info(`txn.start finalizeOrder ${reference}`);

			const checkout = await tx.checkout.findFirst({
				where: { paystackReference: reference },
				include: {
					items: true,
					pricing: true,
					shippingAddress: true,
				},
			});

			if (!checkout) {
				throw new Error("Checkout not found");
			}

			const existingOrder = await tx.order.findFirst({
				where: {
					payment: { reference },
				},
				include: { items: true, address: true, totals: true, payment: true },
			});

			if (existingOrder) {
				logger.general.info(`txn.idempotent existing order ${reference}`);
				return { order: existingOrder, wasCreated: false };
			}

			if (!checkout.shippingAddress) {
				throw new Error("Checkout missing shipping address");
			}

			if (!checkout.pricing) {
				throw new Error("Checkout pricing missing");
			}

			const amountMatches =
				paystackData.amount === checkout.pricing.grandTotalKobo &&
				String(paystackData.currency || "NGN") === "NGN";

			if (!amountMatches) {
				throw new Error("Paystack amount mismatch");
			}

			const paystackEmail =
				paystackData?.customer?.email ||
				(
					await tx.user.findUnique({
						where: { id: checkout.userId },
						select: { email: true },
					})
				)?.email;

			if (!paystackEmail) {
				throw new Error("Missing customer email for payment");
			}

			await tx.payment.upsert({
				where: { reference },
				create: {
					userId: checkout.userId,
					email: paystackEmail,
					reference,
					paystackReference: reference,
					amountKobo: paystackData.amount,
					currency: paystackData.currency || "NGN",
					status: PaymentStatus.SUCCESS,
					paidAt: paystackData.paid_at ? new Date(paystackData.paid_at) : new Date(),
					paystackResponse: paystackData,
				},
				update: {
					status: PaymentStatus.SUCCESS,
					paidAt: paystackData.paid_at ? new Date(paystackData.paid_at) : new Date(),
					paystackResponse: paystackData,
				},
			});

			for (const item of checkout.items) {
				if (!item.productId) {
					throw new Error("Checkout item is missing product reference");
				}
				const res = await tx.product.updateMany({
					where: { id: item.productId, stock: { gte: item.quantity } },
					data: { stock: { decrement: item.quantity } },
				});

				if (res.count === 0) {
					throw new Error("Insufficient stock for one or more items");
				}
			}

			const order = await tx.order.create({
				data: {
					userId: checkout.userId,
					status: OrderStatus.PENDING_FULFILLMENT,
					items: {
						create: checkout.items.map((item: any) => ({
							productId: item.productId,
							name: item.name,
							priceKobo: item.priceKobo,
							weightGrams: item.weightGrams,
							isFragile: item.isFragile,
							isOversize: item.isOversize,
							selectedSize: item.selectedSize,
							selectedColor: item.selectedColor,
							quantity: item.quantity,
						})),
					},
					address: {
						create: {
							state: checkout.shippingAddress.state,
							city: checkout.shippingAddress.city,
							street: checkout.shippingAddress.street,
							landmark: checkout.shippingAddress.landmark ?? null,
							phone: checkout.shippingAddress.phone,
						},
					},
					totals: {
						create: {
							itemsSubtotalKobo: checkout.pricing.itemsSubtotalKobo,
							discountsTotalKobo: checkout.pricing.discountsTotalKobo,
							shippingFeeKobo: checkout.pricing.shippingFeeKobo,
							taxKobo: checkout.pricing.taxKobo,
							grandTotalKobo: checkout.pricing.grandTotalKobo,
						},
					},
					payment: {
						create: {
							provider: PaymentProvider.PAYSTACK,
							reference,
							status: PaymentStatus.SUCCESS,
							paidAt: paystackData.paid_at ? new Date(paystackData.paid_at) : new Date(),
						},
					},
				},
				include: { items: true, address: true, totals: true, payment: true, user: { select: { id: true, name: true, email: true } } },
			});

			await tx.payment.update({
				where: { reference },
				data: { orderId: order.id },
			});

			const cart = await tx.cart.findUnique({ where: { userId: checkout.userId } });
			if (cart) {
				await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
			}

			await tx.checkout.update({
				where: { id: checkout.id },
				data: { status: CheckoutStatus.COMPLETED },
			});

			logger.general.info(`txn.commit finalizeOrder ${reference}`);
			return { order, wasCreated: true };
		});
	};

	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			const result = await execute();

			if (result.wasCreated) {
				await sendOrderConfirmationEmail(result.order);
				await createAdminNotificationsForChannel("newOrders", {
					type: "new_order",
					title: "New order received",
					message: `Order ${result.order.id.slice(-8).toUpperCase()} has been placed successfully.`,
					link: "/orders",
					metadata: { orderId: result.order.id, reference },
				});

				const lowStockProducts = await notifyLowStockProducts(
					(result.order.items || [])
						.map((item: any) => item.productId)
						.filter(Boolean),
				);

				await Promise.all(
					lowStockProducts.map((product) =>
						createAdminNotificationsForChannel("lowStockAlerts", {
							type: "low_stock",
							title: "Low stock alert",
							message: `${product.name} is low in stock (${product.stock} left).`,
							link: "/products",
							metadata: { productId: product.id, stock: product.stock },
						}),
					),
				);
			}

			return result.order;
		} catch (error: any) {
			if (error?.code === "P2002") {
				logger.general.info(`txn.duplicate finalizeOrder ${reference}`);
				return await prisma.order.findFirst({
					where: { payment: { reference } },
					include: { items: true, address: true, totals: true, payment: true, user: { select: { id: true, name: true, email: true } } },
				});
			}
			if (isRetryableError(error) && attempt < 3) {
				logger.general.warn(`txn.retry finalizeOrder ${reference} attempt ${attempt}`);
				await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
				continue;
			}
			logger.errors.error(`txn.abort finalizeOrder ${reference}: ${error.message}`);
			throw error;
		}
	}
};

export const paystackWebhook = async (req: Request, res: Response) => {
	try {
		const rawBody = (req as any).rawBody as Buffer | undefined;
		const signature = req.headers["x-paystack-signature"];

		if (!rawBody || !verifyPaystackSignature(rawBody, signature)) {
			logger.errors.error("Invalid Paystack webhook signature");
			return res.status(400).json({ message: "Invalid signature" });
		}

		const event = req.body;
		logger.general.info(`Paystack webhook received: ${event.event}`);

		if (event.event === "charge.success") {
			const reference = event.data?.reference;
			if (!reference) {
				return res.status(200).json({ message: "Missing reference" });
			}

			const paystackData = await paystackService.verifyTransaction(reference);
			if (paystackData.status !== "success") {
				return res.status(200).json({ message: "Payment not successful" });
			}

			await finalizeOrder(reference, paystackData);
		}

		if (event.event === "refund.processed" || event.event === "refund.failed") {
			const reference =
				event.data?.transaction?.reference ||
				event.data?.reference ||
				event.data?.transaction_reference;

			if (!reference) {
				return res.status(200).json({ message: "Missing refund reference" });
			}

			const isSuccess = event.event === "refund.processed";

				await prisma.$transaction(async (tx: any) => {
				await tx.refund.updateMany({
					where: { paymentReference: reference },
					data: {
						status: isSuccess ? RefundStatus.SUCCESS : RefundStatus.FAILED,
						processedAt: new Date(),
					},
				});

				const orderWithPayment = await tx.order.findFirst({
					where: { payment: { reference } },
					include: { payment: true },
				});

				if (orderWithPayment?.payment) {
					await tx.order.update({
						where: { id: orderWithPayment.id },
						data: {
							payment: {
								update: {
									status: isSuccess ? PaymentStatus.REFUNDED : PaymentStatus.REFUND_FAILED,
								},
							},
						},
					});
				}

				await tx.payment.updateMany({
					where: { reference },
					data: { status: isSuccess ? PaymentStatus.REFUNDED : PaymentStatus.REFUND_FAILED },
				});
			});
		}

		return res.status(200).json({ message: "Webhook processed" });
	} catch (error: any) {
		logger.errors.error(`Paystack webhook error: ${error.message}`);
		return res.status(200).json({ message: "Webhook processed" });
	}
};

export const verifyPayment = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		const { reference } = req.params;

		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}
		if (!reference) {
			return res.status(400).json({ message: "Payment reference is required" });
		}

		const existingOrder = await prisma.order.findFirst({
			where: {
				userId,
				payment: { reference },
			},
			include: { items: true, address: true, totals: true, payment: true },
		});
		if (existingOrder) {
			return res.status(200).json({ status: "success", order: existingOrder });
		}

		const checkout = await prisma.checkout.findFirst({
			where: {
				userId,
				paystackReference: reference,
			},
		});
		if (!checkout) {
			return res.status(404).json({ message: "Checkout not found for reference" });
		}

		const paystackData = await paystackService.verifyTransaction(reference);
		if (paystackData.status !== "success") {
			return res.status(200).json({ status: paystackData.status || "pending" });
		}

		await finalizeOrder(reference, paystackData);

		const order = await prisma.order.findFirst({
			where: {
				userId,
				payment: { reference },
			},
			include: { items: true, address: true, totals: true, payment: true },
		});

		if (!order) {
			return res.status(202).json({ status: "processing" });
		}

		return res.status(200).json({ status: "success", order });
	} catch (error: any) {
		logger.errors.error(`Paystack verify error: ${error.message}`);
		return res.status(500).json({ message: error.message || "Failed to verify payment" });
	}
};
