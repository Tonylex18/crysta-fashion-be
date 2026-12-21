import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { Role } from "../../shared/enums/user-role.enum";
import { OrderStatus, PaymentStatus, RefundStatus } from "../../generated/prisma/client";
import { reconcileRefundStatus, refundViaPaystack } from "../payments/refund.service";
import { sendOrderStatusEmail, sendPaymentStatusEmail } from "../notifications/automation.service";
import { getStoreOrderStats } from "./customer-stats";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const orderInclude = {
	items: {
		include: {
			product: {
				select: {
					imageUrl: true,
					images: true,
				},
			},
		},
	},
	address: true,
	pickup: true,
	totals: true,
	payment: true,
	user: { select: { id: true, name: true, email: true } },
	refunds: true,
} as const;

const normalizeOrderStatus = (status?: string) => {
	switch (status) {
		case OrderStatus.PENDING_FULFILLMENT:
			return "pending";
		case OrderStatus.PROCESSING:
			return "confirmed";
		case OrderStatus.SHIPPED:
			return "shipped";
		case OrderStatus.DELIVERED:
			return "delivered";
		case OrderStatus.CANCELLED:
			return "cancelled";
		default:
			return status ? status.toLowerCase() : undefined;
	}
};

const normalizePaymentStatus = (status?: PaymentStatus | null) => {
	switch (status) {
		case PaymentStatus.SUCCESS:
			return "paid";
		case PaymentStatus.PENDING:
			return "pending";
		case PaymentStatus.FAILED:
		case PaymentStatus.ABANDONED:
			return "failed";
		case PaymentStatus.REFUND_PENDING:
			return "refund_pending";
		case PaymentStatus.REFUNDED:
			return "refunded";
		case PaymentStatus.REFUND_FAILED:
			return "refund_failed";
	}
	return status ? String(status).toLowerCase() : undefined;
};

export const mapOrder = (order: any) => {
	return {
		_id: order.id,
		id: order.id,
		user_id: order.userId,
		order_status: normalizeOrderStatus(order.status),
		payment_status: normalizePaymentStatus(order.payment?.status),
		payment_reference: order.payment?.reference,
		user: order.user
			? {
				id: order.user.id,
				name: order.user.name,
				email: order.user.email,
			  }
			: undefined,
		status: order.status.toLowerCase(),
		createdAt: order.createdAt,
		updatedAt: order.updatedAt,
			items: (order.items || []).map((item: any) => ({
				_id: item.id,
				id: item.id,
				product_id: item.productId,
				name: item.name,
				price_kobo: item.priceKobo,
				weight_grams: item.weightGrams,
				is_fragile: item.isFragile,
				is_oversize: item.isOversize,
				image_url: item.product?.imageUrl ?? undefined,
				images: item.product?.images ?? [],
				selected_size: item.selectedSize ?? undefined,
				selected_color: item.selectedColor ?? undefined,
				quantity: item.quantity,
			})),
		address: order.address
			? {
				state: order.address.state,
				city: order.address.city,
				street: order.address.street,
				landmark: order.address.landmark ?? undefined,
				phone: order.address.phone,
			  }
			: null,
		pickup: order.pickup
			? {
				station_id: order.pickup.stationId ?? null,
				station_name: order.pickup.stationName,
				station_address: order.pickup.stationAddress,
				state: order.pickup.state,
				city: order.pickup.city,
				latitude: order.pickup.latitude,
				longitude: order.pickup.longitude,
				logistics_name: order.pickup.logisticsName,
				logistics_phone: order.pickup.logisticsPhone,
				contact_name: order.pickup.contactName,
				contact_phone: order.pickup.contactPhone,
			  }
			: null,
		totals: order.totals
			? {
				items_subtotal_kobo: order.totals.itemsSubtotalKobo,
				discounts_total_kobo: order.totals.discountsTotalKobo,
				shipping_fee_kobo: order.totals.shippingFeeKobo,
				tax_kobo: order.totals.taxKobo,
				grand_total_kobo: order.totals.grandTotalKobo,
			  }
			: null,
		payment: order.payment
			? {
				provider: order.payment.provider?.toLowerCase(),
				reference: order.payment.reference,
				status: order.payment.status?.toLowerCase(),
				paid_at: order.payment.paidAt,
			  }
			: null,
	};
};

const syncOrderRefundIfNeeded = async (order: any) => {
	const paymentStatus = order.payment?.status as PaymentStatus | undefined;
	const latestRefund = Array.isArray(order.refunds) ? order.refunds[0] : undefined;
	const refundStatus = latestRefund?.status as RefundStatus | undefined;

	if (
		paymentStatus !== PaymentStatus.REFUND_PENDING &&
		refundStatus !== RefundStatus.PENDING
	) {
		return false;
	}

	if (!order.payment?.reference) {
		return false;
	}

	try {
		return await reconcileRefundStatus({
			orderId: order.id,
			reference: order.payment.reference,
			paymentStatus,
			refundStatus,
		});
	} catch (error: any) {
		console.error(`Refund reconciliation failed for order ${order.id}:`, error.message || error);
		return false;
	}
};

export const getOrderById = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		const role = req.user?.role;
		const { id } = req.params;

		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid order id" });
		}

		const order = await prisma.order.findFirst({
			where: role === Role.ADMIN ? { id } : { id, userId },
			include: orderInclude,
		});

		if (!order) {
			return res.status(404).json({ message: "Order not found" });
		}

		const wasUpdated = await syncOrderRefundIfNeeded(order);
		if (wasUpdated) {
			const refreshedOrder = await prisma.order.findFirst({
				where: role === Role.ADMIN ? { id } : { id, userId },
				include: orderInclude,
			});

			if (refreshedOrder) {
				return res.status(200).json(mapOrder(refreshedOrder));
			}
		}

		return res.status(200).json(mapOrder(order));
	} catch (error: any) {
		console.error("Fetch order error:", error);
		return res.status(500).json({ message: "Failed to fetch order" });
	}
};

export const getOrderByReference = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		const role = req.user?.role;
		const { reference } = req.params;

		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}
		if (!reference) {
			return res.status(400).json({ message: "Reference is required" });
		}

		const order = await prisma.order.findFirst({
			where: role === Role.ADMIN
				? { payment: { reference } }
				: { userId, payment: { reference } },
			include: orderInclude,
		});

		if (!order) {
			return res.status(404).json({ message: "Order not found" });
		}

		const wasUpdated = await syncOrderRefundIfNeeded(order);
		if (wasUpdated) {
			const refreshedOrder = await prisma.order.findFirst({
				where: role === Role.ADMIN
					? { payment: { reference } }
					: { userId, payment: { reference } },
				include: orderInclude,
			});

			if (refreshedOrder) {
				return res.status(200).json(mapOrder(refreshedOrder));
			}
		}

		return res.status(200).json(mapOrder(order));
	} catch (error: any) {
		console.error("Fetch order error:", error);
		return res.status(500).json({ message: "Failed to fetch order" });
	}
};

export const listOrders = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		const role = req.user?.role;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const orders = await prisma.order.findMany({
			where: role === Role.ADMIN ? {} : { userId },
			orderBy: { createdAt: "desc" },
			include: orderInclude,
		});

		const syncResults = await Promise.all(orders.map((order: any) => syncOrderRefundIfNeeded(order)));
		const latestOrders = syncResults.some(Boolean)
			? await prisma.order.findMany({
				where: role === Role.ADMIN ? {} : { userId },
				orderBy: { createdAt: "desc" },
				include: orderInclude,
			  })
			: orders;

		// Admins also get the store-wide figures for the dashboard, computed like the customer list.
		const summary = role === Role.ADMIN ? await getStoreOrderStats() : undefined;
		return res.status(200).json({ orders: latestOrders.map(mapOrder), ...(summary && { summary }) });
	} catch (error: any) {
		console.error("List orders error:", error);
		return res.status(500).json({ message: "Failed to fetch orders" });
	}
};

const parseOrderStatus = (value: string) => {
	const normalized = value.replace(/\s+/g, "_").toUpperCase();
	if (normalized === "PENDING") {
		return OrderStatus.PENDING_FULFILLMENT;
	}
	if (normalized === "CONFIRMED") {
		return OrderStatus.PROCESSING;
	}
	const allowed = new Set(Object.values(OrderStatus));
	return allowed.has(normalized as OrderStatus) ? (normalized as OrderStatus) : null;
};

const parsePaymentStatus = (value: string) => {
	const normalized = value.replace(/\s+/g, "_").toUpperCase();
	if (normalized === "PAID") {
		return PaymentStatus.SUCCESS;
	}
	const allowed = new Set(Object.values(PaymentStatus));
	return allowed.has(normalized as PaymentStatus) ? (normalized as PaymentStatus) : null;
};

// Set only by the Paystack webhook/verify and the refund service, never by hand. A payment in one of
// these states is also locked, so an admin can't hide a paid or refunded order by marking it failed.
const SYSTEM_PAYMENT_STATUSES = new Set<PaymentStatus>([
	PaymentStatus.SUCCESS,
	PaymentStatus.REFUND_PENDING,
	PaymentStatus.REFUNDED,
	PaymentStatus.REFUND_FAILED,
	PaymentStatus.FAILED_FULFILLMENT,
]);

// Allowed next steps for each order status. DELIVERED and CANCELLED are final.
// Shipped orders can't be cancelled here: they need a return first.
const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
	[OrderStatus.PENDING_FULFILLMENT]: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
	[OrderStatus.PROCESSING]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
	[OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
	[OrderStatus.DELIVERED]: [],
	[OrderStatus.CANCELLED]: [],
	// Pickup steps: not reachable from this form; set by the pickup dispatch flow (a later change).
	[OrderStatus.DISPATCHED]: [],
	[OrderStatus.READY_FOR_PICKUP]: [],
	[OrderStatus.COLLECTED]: [],
};

const canTransitionOrder = (from: OrderStatus, to: OrderStatus) =>
	ORDER_STATUS_TRANSITIONS[from]?.includes(to) ?? false;

const transitionErrorMessage = (from: OrderStatus, to: OrderStatus) => {
	// Same words as the admin status dropdown.
	const label = (status: OrderStatus) =>
		status === OrderStatus.PENDING_FULFILLMENT ? "pending" : status.toLowerCase();
	const next = ORDER_STATUS_TRANSITIONS[from] ?? [];
	return next.length
		? `Can't change a ${label(from)} order to ${label(to)}. Allowed: ${next.map(label).join(", ")}`
		: `This order is ${label(from)} and can't be changed`;
};

export const updateOrderStatus = async (req: Request, res: Response) => {
	try {
		const role = req.user?.role;
		if (role !== Role.ADMIN) {
			return res.status(403).json({ message: "Forbidden" });
		}

		const { id } = req.params;
		const { status } = req.body;

		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid order id" });
		}
		if (!status) {
			return res.status(400).json({ message: "Status is required" });
		}

		const parsed = parseOrderStatus(String(status));
		if (!parsed) {
			return res.status(400).json({ message: "Invalid status value" });
		}

		const existingOrder = await prisma.order.findUnique({
			where: { id },
			include: orderInclude,
		});
		if (!existingOrder) {
			return res.status(404).json({ message: "Order not found" });
		}

		if (existingOrder.status === parsed) {
			return res.status(200).json(mapOrder(existingOrder));
		}
		// Cancelling must go through the cancel action, which also refunds the payment.
		if (parsed === OrderStatus.CANCELLED) {
			return res.status(400).json({ message: "Use the cancel action to cancel an order" });
		}
		if (!canTransitionOrder(existingOrder.status, parsed)) {
			return res.status(409).json({ message: transitionErrorMessage(existingOrder.status, parsed) });
		}

		// Only update if the status is still the one we checked, so two admins can't skip a step.
		const { count } = await prisma.order.updateMany({
			where: { id, status: existingOrder.status },
			data: { status: parsed },
		});
		if (count === 0) {
			return res.status(409).json({ message: "Order status changed meanwhile; reload and try again" });
		}

		const order = await prisma.order.findUniqueOrThrow({
			where: { id },
			include: orderInclude,
		});

		await sendOrderStatusEmail(order, parsed);

		return res.status(200).json(mapOrder(order));
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to update order status" });
	}
};

export const updatePaymentStatus = async (req: Request, res: Response) => {
	try {
		const role = req.user?.role;
		if (role !== Role.ADMIN) {
			return res.status(403).json({ message: "Forbidden" });
		}

		const { id } = req.params;
		const { paymentStatus } = req.body;

		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid order id" });
		}
		if (!paymentStatus) {
			return res.status(400).json({ message: "paymentStatus is required" });
		}

		const parsed = parsePaymentStatus(String(paymentStatus));
		if (!parsed) {
			return res.status(400).json({ message: "Invalid payment status value" });
		}
		if (SYSTEM_PAYMENT_STATUSES.has(parsed)) {
			return res.status(400).json({
				message: "Paid and refund statuses are set by Paystack and the refund service, not by hand",
			});
		}

		const existingOrder = await prisma.order.findUnique({
			where: { id },
			include: orderInclude,
		});
		if (!existingOrder) {
			return res.status(404).json({ message: "Order not found" });
		}
		if (!existingOrder.payment) {
			return res.status(409).json({ message: "This order has no payment record" });
		}
		const currentPaymentStatus = existingOrder.payment.status;
		if (SYSTEM_PAYMENT_STATUSES.has(currentPaymentStatus)) {
			return res.status(409).json({
				message: "This payment was settled by Paystack and can't be changed by hand",
			});
		}

		// Only update if nobody changed it meanwhile (e.g. the webhook marking it paid).
		const { count } = await prisma.orderPayment.updateMany({
			where: { id: existingOrder.payment.id, status: currentPaymentStatus },
			data: { status: parsed },
		});
		if (count === 0) {
			return res.status(409).json({ message: "Payment status changed meanwhile; reload and try again" });
		}

		const order = await prisma.order.findUniqueOrThrow({
			where: { id },
			include: orderInclude,
		});

		if (existingOrder.payment?.status !== parsed) {
			await sendPaymentStatusEmail(order, parsed);
		}

		return res.status(200).json(mapOrder(order));
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to update payment status" });
	}
};

export const cancelOrder = async (req: Request, res: Response) => {
	try {
		const role = req.user?.role;
		if (role !== Role.ADMIN) {
			return res.status(403).json({ message: "Forbidden" });
		}

		const { id } = req.params;
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid order id" });
		}

		const order = await prisma.order.findFirst({
			where: { id },
			include: { payment: true, totals: true, items: true, address: true, pickup: true, user: { select: { id: true, name: true, email: true } } },
		});

		if (!order) {
			return res.status(404).json({ message: "Order not found" });
		}
		if (!canTransitionOrder(order.status, OrderStatus.CANCELLED)) {
			return res.status(409).json({ message: transitionErrorMessage(order.status, OrderStatus.CANCELLED) });
		}

		// Conditional, so a double click or two admins can't cancel (and refund) twice.
		const { count } = await prisma.order.updateMany({
			where: { id, status: order.status },
			data: { status: OrderStatus.CANCELLED },
		});
		if (count === 0) {
			return res.status(409).json({ message: "Order status changed meanwhile; reload and try again" });
		}

		const updated = await prisma.order.findUniqueOrThrow({
			where: { id },
			include: orderInclude,
		});

		await sendOrderStatusEmail(updated, OrderStatus.CANCELLED);

		if (updated.payment?.status === PaymentStatus.SUCCESS) {
			try {
				await refundViaPaystack({
					id: updated.id,
					payment: updated.payment,
					totals: updated.totals,
				});
			} catch (error: any) {
				return res.status(202).json({
					message: error.message || "Refund initiation failed",
					...mapOrder(updated),
				});
			}
		}

		return res.status(200).json(mapOrder(updated));
	} catch (error: any) {
		return res.status(500).json({ message: error.message || "Failed to cancel order" });
	}
};
