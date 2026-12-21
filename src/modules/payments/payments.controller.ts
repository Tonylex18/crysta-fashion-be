import { Request, Response } from "express";
import crypto from "crypto";
import { prisma } from "../../utils/prisma";
import { paystackService } from "./paystack.service";
import logger from "../../utils/logging";
import { OrderStatus, PaymentProvider, PaymentStatus, CheckoutStatus, RefundStatus } from "../../generated/prisma/client";
import { createAdminNotificationsForChannel } from "../notifications/admin-notification.service";
import {
	notifyLowStockProducts,
	sendFailedFulfillmentEmail,
	sendOrderConfirmationEmail,
} from "../notifications/automation.service";
import { mapOrder } from "../customers/order.controller";

const verifyPaystackSignature = (rawBody: Buffer, signature: string | string[] | undefined) => {
	const secret = process.env.PAYSTACK_SECRET_KEY;
	if (!secret || typeof signature !== "string" || !signature) {
		return false;
	}

	const expected = Buffer.from(crypto.createHmac("sha512", secret).update(rawBody).digest("hex"), "utf8");
	const received = Buffer.from(signature, "utf8");

	return expected.length === received.length && crypto.timingSafeEqual(expected, received);
};

const EXPECTED_CURRENCY = "NGN";

/**
 * A payment that can never be fulfilled as-is (unknown reference, wrong amount or
 * currency). Retrying won't help, so the webhook acknowledges it and admins are alerted.
 */
class PaymentMismatchError extends Error {
	constructor(message: string, public readonly details: Record<string, unknown> = {}) {
		super(message);
		this.name = "PaymentMismatchError";
	}
}

/**
 * Checks Paystack's verified transaction against what we stored when the payment was
 * initialised. Never trusts amounts from the client or from the webhook body.
 */
const assertPaystackMatchesCheckout = (
	paystackData: any,
	reference: string,
	checkout: { id: string; pricing: { grandTotalKobo: number } },
) => {
	const details = {
		reference,
		checkoutId: checkout.id,
		expectedAmountKobo: checkout.pricing.grandTotalKobo,
		paidAmountKobo: paystackData?.amount,
		paidCurrency: paystackData?.currency,
	};

	if (paystackData?.status !== "success") {
		throw new PaymentMismatchError("Paystack transaction is not successful", details);
	}
	if (paystackData?.reference !== reference) {
		throw new PaymentMismatchError("Paystack reference mismatch", details);
	}
	if (!Number.isInteger(paystackData?.amount) || paystackData.amount !== checkout.pricing.grandTotalKobo) {
		throw new PaymentMismatchError("Paystack amount mismatch", details);
	}
	if (paystackData?.currency !== EXPECTED_CURRENCY) {
		throw new PaymentMismatchError("Paystack currency mismatch", details);
	}
	const metadataCheckoutId = paystackData?.metadata?.checkout_id;
	if (metadataCheckoutId && metadataCheckoutId !== checkout.id) {
		throw new PaymentMismatchError("Paystack metadata checkout mismatch", details);
	}
};

const reportPaymentMismatch = async (error: PaymentMismatchError) => {
	logger.errors.error(`Paystack payment mismatch: ${error.message} ${JSON.stringify(error.details)}`);
	try {
		await createAdminNotificationsForChannel("newOrders", {
			type: "payment_mismatch",
			title: "Payment needs review",
			message: `A Paystack payment (${String(error.details.reference)}) could not be matched to its checkout: ${error.message}. The customer may have been charged without an order.`,
			link: "/orders",
			metadata: JSON.parse(JSON.stringify(error.details)),
		});
	} catch (notifyError: any) {
		logger.errors.error(`Failed to notify admins of payment mismatch: ${notifyError?.message}`);
	}
};

/**
 * Paystack charged the customer (and the amount matched), but the order can't be created,
 * e.g. an item sold out. Retrying won't help: the payment is refunded instead.
 */
class FulfillmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FulfillmentError";
	}
}

/**
 * Records the failed fulfilment, refunds the full Paystack charge, and tells the admins and
 * the customer. Idempotent: the unique Refund.paymentReference means webhook retries and the
 * verify endpoint can't refund the same payment twice.
 */
const handleFailedFulfillment = async (reference: string, paystackData: any, error: FulfillmentError) => {
	const checkout = await prisma.checkout.findFirst({
		where: { paystackReference: reference },
		include: { user: { select: { id: true, name: true, email: true } } },
	});
	if (!checkout) {
		throw new PaymentMismatchError("No checkout found for Paystack reference", { reference });
	}

	const amountKobo: number = paystackData.amount;
	const email: string = checkout.user?.email || paystackData?.customer?.email;
	const paidAt = paystackData.paid_at ? new Date(paystackData.paid_at) : new Date();
	const metadata = { fulfillmentFailure: { reason: error.message, at: new Date().toISOString() } };

	try {
		await prisma.$transaction(async (tx: any) => {
			// Claims the refund for this reference; a second attempt fails here with P2002.
			await tx.refund.create({
				data: { paymentReference: reference, amountKobo, status: RefundStatus.PENDING },
			});
			await tx.payment.upsert({
				where: { reference },
				create: {
					userId: checkout.userId,
					email,
					reference,
					paystackReference: reference,
					amountKobo,
					currency: EXPECTED_CURRENCY,
					status: PaymentStatus.FAILED_FULFILLMENT,
					paidAt,
					metadata,
					paystackResponse: paystackData,
				},
				update: { status: PaymentStatus.FAILED_FULFILLMENT, paidAt, metadata, paystackResponse: paystackData },
			});
			await tx.checkout.update({
				where: { id: checkout.id },
				data: { status: CheckoutStatus.EXPIRED },
			});
		});
	} catch (claimError: any) {
		if (claimError?.code === "P2002") {
			logger.general.info(`fulfillment.failed already handled ${reference}`);
			return { refundStarted: true, amountKobo, alreadyHandled: true };
		}
		throw claimError;
	}

	logger.errors.error(`fulfillment.failed ${reference}: ${error.message}`);

	let refundStarted = false;
	try {
		await paystackService.refundTransaction({ transaction: reference });
		refundStarted = true;
		logger.general.info(`refund.initiated (no order) ${reference}`);
	} catch (refundError: any) {
		logger.errors.error(`refund.failed (no order) ${reference}: ${refundError?.message}`);
	}

	// Only move on from FAILED_FULFILLMENT, so a refund.processed webhook that already
	// marked the payment REFUNDED is never overwritten.
	await prisma.$transaction([
		prisma.payment.updateMany({
			where: { reference, status: PaymentStatus.FAILED_FULFILLMENT },
			data: { status: refundStarted ? PaymentStatus.REFUND_PENDING : PaymentStatus.REFUND_FAILED },
		}),
		prisma.refund.updateMany({
			where: { paymentReference: reference, status: RefundStatus.PENDING },
			data: refundStarted ? {} : { status: RefundStatus.FAILED, processedAt: new Date() },
		}),
	]);

	try {
		await createAdminNotificationsForChannel("newOrders", {
			type: refundStarted ? "payment_refunded_unfulfilled" : "payment_refund_failed",
			title: refundStarted ? "Paid order could not be fulfilled" : "Refund needed: paid order not fulfilled",
			message: refundStarted
				? `Payment ${reference} was charged but no order was created (${error.message}). A full refund has been started automatically.`
				: `Payment ${reference} was charged but no order was created (${error.message}). The automatic refund FAILED: refund it manually in Paystack.`,
			link: "/orders",
			metadata: { reference, checkoutId: checkout.id, amountKobo, reason: error.message, refundStarted },
		});
	} catch (notifyError: any) {
		logger.errors.error(`Failed to notify admins of failed fulfilment ${reference}: ${notifyError?.message}`);
	}

	if (email) {
		try {
			await sendFailedFulfillmentEmail({ email, name: checkout.user?.name, reference, amountKobo, refundStarted });
		} catch (mailError: any) {
			logger.errors.error(`Failed to email customer about failed fulfilment ${reference}: ${mailError?.message}`);
		}
	}

	return { refundStarted, amountKobo, alreadyHandled: false };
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
					pickup: { include: { station: true } },
				},
			});

			if (!checkout) {
				throw new PaymentMismatchError("No checkout found for Paystack reference", { reference });
			}

			const existingOrder = await tx.order.findFirst({
				where: {
					payment: { reference },
				},
				include: { items: true, address: true, pickup: true, totals: true, payment: true },
			});

			if (existingOrder) {
				logger.general.info(`txn.idempotent existing order ${reference}`);
				return { order: existingOrder, wasCreated: false };
			}

			// Already refunded after a failed fulfilment: never turn it into an order later
			// (e.g. after a restock), or the customer would get the goods and their money back.
			const priorRefund = await tx.refund.findUnique({ where: { paymentReference: reference } });
			if (priorRefund) {
				throw new FulfillmentError("Payment was already refunded after a failed fulfilment");
			}

			if (!checkout.pricing) {
				throw new Error("Checkout pricing missing");
			}

			assertPaystackMatchesCheckout(paystackData, reference, checkout);

			// A pickup station, or (for home delivery) an address. Paid for, so the order is made
			// even if the station was deactivated after payment: it keeps the details as chosen.
			const pickup = checkout.pickup;
			if (!pickup && !checkout.shippingAddress) {
				throw new FulfillmentError("Checkout missing delivery details");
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
					amountKobo: checkout.pricing.grandTotalKobo,
					currency: EXPECTED_CURRENCY,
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
					throw new FulfillmentError("A product in the order no longer exists");
				}
				const res = await tx.product.updateMany({
					where: { id: item.productId, stock: { gte: item.quantity } },
					data: { stock: { decrement: item.quantity } },
				});

				if (res.count === 0) {
					throw new FulfillmentError("Insufficient stock for one or more items");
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
					...(pickup
						? {
								pickup: {
									create: {
										stationId: pickup.station.id,
										stationName: pickup.station.name,
										stationAddress: pickup.station.address,
										state: pickup.station.state,
										city: pickup.station.city,
										latitude: pickup.station.latitude,
										longitude: pickup.station.longitude,
										logisticsName: pickup.station.logisticsName,
										logisticsPhone: pickup.station.logisticsPhone,
										contactName: pickup.contactName,
										contactPhone: pickup.contactPhone,
									},
								},
							}
						: {
								address: {
									create: {
										state: checkout.shippingAddress.state,
										city: checkout.shippingAddress.city,
										street: checkout.shippingAddress.street,
										landmark: checkout.shippingAddress.landmark ?? null,
										phone: checkout.shippingAddress.phone,
									},
								},
							}),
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
				include: { items: true, address: true, pickup: true, totals: true, payment: true, user: { select: { id: true, name: true, email: true } } },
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
				await afterOrderCreated(result.order, reference);
			}

			return result.order;
		} catch (error: any) {
			if (error?.code === "P2002") {
				logger.general.info(`txn.duplicate finalizeOrder ${reference}`);
				return await prisma.order.findFirst({
					where: { payment: { reference } },
					include: { items: true, address: true, pickup: true, totals: true, payment: true, user: { select: { id: true, name: true, email: true } } },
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

/**
 * Runs once the order is committed. Each step is best effort: a failure (e.g. an admin account
 * deleted mid-notification) is logged with the order id and never fails the webhook. The order
 * already exists, so a non-200 would only make Paystack retry and skip the remaining steps.
 */
const afterOrderCreated = async (order: any, reference: string) => {
	const step = async (name: string, run: () => Promise<unknown>) => {
		try {
			await run();
		} catch (error: any) {
			logger.errors.error(`After-order step "${name}" failed for order ${order.id} (${reference}): ${error?.message}`);
		}
	};

	await step("confirmation email", () => sendOrderConfirmationEmail(order));
	await step("new order notification", () =>
		createAdminNotificationsForChannel("newOrders", {
			type: "new_order",
			title: "New order received",
			message: `Order ${order.id.slice(-8).toUpperCase()} has been placed successfully.`,
			link: "/orders",
			metadata: { orderId: order.id, reference },
		}),
	);

	let lowStockProducts: Awaited<ReturnType<typeof notifyLowStockProducts>> = [];
	await step("low stock check", async () => {
		lowStockProducts = await notifyLowStockProducts((order.items || []).map((item: any) => item.productId).filter(Boolean));
	});
	await Promise.all(
		lowStockProducts.map((product) =>
			step(`low stock notification ${product.id}`, () =>
				createAdminNotificationsForChannel("lowStockAlerts", {
					type: "low_stock",
					title: "Low stock alert",
					message: `${product.name} is low in stock (${product.stock} left).`,
					link: "/products",
					metadata: { productId: product.id, stock: product.stock },
				}),
			),
		),
	);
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

			// Never trust the webhook body: re-fetch the transaction from Paystack.
			const paystackData = await paystackService.verifyTransaction(reference);
			if (paystackData.status !== "success") {
				return res.status(200).json({ message: "Payment not successful" });
			}

			try {
				await finalizeOrder(reference, paystackData);
			} catch (error: any) {
				if (error instanceof PaymentMismatchError) {
					await reportPaymentMismatch(error);
					return res.status(200).json({ message: "Payment flagged for review" });
				}
				if (error instanceof FulfillmentError) {
					// 200 so Paystack stops retrying; the refund is already handled (and idempotent).
					await handleFailedFulfillment(reference, paystackData, error);
					return res.status(200).json({ message: "Order could not be fulfilled; refund handled" });
				}
				throw error;
			}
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
		// Transient failure (DB, network): respond 500 so Paystack retries the webhook
		// instead of leaving a paid checkout without an order. finalizeOrder is idempotent.
		logger.errors.error(`Paystack webhook error: ${error.message}`);
		return res.status(500).json({ message: "Webhook processing failed" });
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
			include: { items: true, address: true, pickup: true, totals: true, payment: true },
		});
		if (existingOrder) {
			return res.status(200).json({ status: "success", order: mapOrder(existingOrder) });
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

		try {
			await finalizeOrder(reference, paystackData);
		} catch (error: any) {
			if (error instanceof PaymentMismatchError) {
				await reportPaymentMismatch(error);
				return res.status(409).json({
					status: "review",
					message: "We couldn't match this payment to your order. Our team has been notified and will contact you.",
				});
			}
			if (error instanceof FulfillmentError) {
				await handleFailedFulfillment(reference, paystackData, error);
				return res.status(409).json({
					status: "refunded",
					message:
						"We couldn't complete your order because an item is no longer available. Your payment is being refunded in full, and we've emailed you the details.",
				});
			}
			throw error;
		}

		const order = await prisma.order.findFirst({
			where: {
				userId,
				payment: { reference },
			},
			include: { items: true, address: true, pickup: true, totals: true, payment: true },
		});

		if (!order) {
			return res.status(202).json({ status: "processing" });
		}

		return res.status(200).json({ status: "success", order: mapOrder(order) });
	} catch (error: any) {
		logger.errors.error(`Paystack verify error: ${error.message}`);
		return res.status(500).json({ message: "Failed to verify payment" });
	}
};
