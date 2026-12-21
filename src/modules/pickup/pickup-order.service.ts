import { OrderStatus } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { INVALID_PHONE_MESSAGE, normalizeNigerianPhone } from "../../utils/phone";
import { canTransitionOrder, orderNumber, transitionErrorMessage } from "../customers/order-status";
import { sendPickupDispatchedEmail, sendPickupReadyEmail } from "../notifications/automation.service";
import { logSafeFailure } from "../personalisation/safe-log";

// The pickup steps an admin takes on an order: Dispatch (driver details), Ready for pickup and
// Collected. Each moves the status one step, only from the step before, and records when.
// Dispatched and Ready for pickup also leave the customer an in-app notice (saved with the
// status change) and an email (sent afterwards; a failed email doesn't undo the step).

export class PickupOrderError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly fields?: Record<string, string>,
	) {
		super(message);
	}
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WAYBILL = /^[A-Za-z0-9][A-Za-z0-9 \-/]{0,59}$/;
const NOT_FOUND = "We couldn't find that pickup order.";

export const NOTICE_TYPES = {
	dispatched: "ORDER_DISPATCHED",
	ready: "ORDER_READY_FOR_PICKUP",
} as const;

const ORDER_LINK = "/dashboard";

export type DispatchDetails = { driverName: string; driverPhone: string; waybillNumber: string | null };

/** Checks { driver_name, driver_phone, waybill_number? }. */
export const parseDispatchDetails = (body: unknown): DispatchDetails => {
	const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const fields: Record<string, string> = {};

	const driverName = typeof input.driver_name === "string" ? input.driver_name.trim() : "";
	if (!driverName) fields.driver_name = "Enter the driver's name.";
	else if (driverName.length > 100) fields.driver_name = "Keep the driver's name under 100 characters.";
	else if (CONTROL_CHARS.test(driverName)) fields.driver_name = "Enter the name without special characters.";

	const driverPhone = normalizeNigerianPhone(input.driver_phone);
	if (!driverPhone) fields.driver_phone = INVALID_PHONE_MESSAGE;

	let waybillNumber: string | null = null;
	if (input.waybill_number !== undefined && input.waybill_number !== null && input.waybill_number !== "") {
		const value = typeof input.waybill_number === "string" ? input.waybill_number.trim() : "";
		if (value && !WAYBILL.test(value)) fields.waybill_number = "Use letters, numbers, spaces, - or / (up to 60).";
		else waybillNumber = value || null;
	}

	if (Object.keys(fields).length > 0) {
		throw new PickupOrderError("Please check the highlighted fields.", 400, fields);
	}
	return { driverName, driverPhone: driverPhone as string, waybillNumber };
};

const loadPickupOrder = async (orderId: string) => {
	const order = await prisma.order.findUnique({
		where: { id: orderId },
		select: { id: true, status: true, userId: true, pickup: true },
	});
	if (!order || !order.pickup) throw new PickupOrderError(NOT_FOUND, 404);
	return order as typeof order & { pickup: NonNullable<typeof order.pickup> };
};

const ORDER_FOR_EMAIL = {
	id: true,
	status: true,
	user: { select: { name: true, email: true } },
	pickup: true,
} as const;

/**
 * Moves a pickup order from `from` to `to` (only if it is still at `from`, so two admins can't
 * both apply a step), updates the pickup details and adds the customer's notice, all at once.
 */
const moveStep = async (
	orderId: string,
	to: OrderStatus,
	pickupData: Record<string, unknown>,
	notice?: (order: Awaited<ReturnType<typeof loadPickupOrder>>, number: string) => { type: string; title: string; message: string },
) => {
	const order = await loadPickupOrder(orderId);
	if (!canTransitionOrder(order.status, to, true)) {
		throw new PickupOrderError(transitionErrorMessage(order.status, to, true), 409);
	}
	await prisma.$transaction(async (tx) => {
		const { count } = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { status: to } });
		if (count === 0) throw new PickupOrderError("Order status changed meanwhile; reload and try again", 409);
		const pickup = await tx.orderPickup.update({ where: { orderId: order.id }, data: pickupData });
		if (notice) {
			const content = notice({ ...order, pickup }, orderNumber(order.id));
			await tx.customerNotification.create({
				data: { userId: order.userId, orderId: order.id, link: ORDER_LINK, ...content },
			});
		}
	});
	return prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: ORDER_FOR_EMAIL });
};

const emailQuietly = async (what: string, send: () => Promise<void>) => {
	try {
		await send();
	} catch (error) {
		logSafeFailure(`Pickup ${what} email`, error);
	}
};

/** Processing -> Dispatched, with the driver's details. */
export const dispatchOrder = async (orderId: string, body: unknown) => {
	const details = parseDispatchDetails(body);
	const order = await moveStep(
		orderId,
		OrderStatus.DISPATCHED,
		{ ...details, dispatchedAt: new Date() },
		(o, number) => ({
			type: NOTICE_TYPES.dispatched,
			title: "Your order is on its way",
			message:
				`Order ${number} has been dispatched to ${o.pickup.stationName}, ${o.pickup.city}. ` +
				`Driver: ${details.driverName}, ${details.driverPhone}.` +
				(details.waybillNumber ? ` Waybill: ${details.waybillNumber}.` : ""),
		}),
	);
	await emailQuietly("dispatched", () => sendPickupDispatchedEmail(order));
	return order;
};

/** Dispatched -> Ready for pickup. */
export const markReadyForPickup = async (orderId: string) => {
	const order = await moveStep(orderId, OrderStatus.READY_FOR_PICKUP, { readyAt: new Date() }, (o, number) => ({
		type: NOTICE_TYPES.ready,
		title: "Your order is ready for pickup",
		message: `Order ${number} is ready to collect at ${o.pickup.stationName}, ${o.pickup.stationAddress}. Please bring your order number.`,
	}));
	await emailQuietly("ready", () => sendPickupReadyEmail(order));
	return order;
};

/** Ready for pickup -> Collected. No notice: the customer has it. */
export const markCollected = async (orderId: string) =>
	moveStep(orderId, OrderStatus.COLLECTED, { collectedAt: new Date() });

/** What the parcel label shows: the person collecting, their phone, the park and the order number. */
export const pickupLabel = async (orderId: string) => {
	const order = await prisma.order.findUnique({
		where: { id: orderId },
		select: { id: true, status: true, createdAt: true, pickup: true },
	});
	if (!order || !order.pickup) throw new PickupOrderError(NOT_FOUND, 404);
	const p = order.pickup;
	return {
		order_id: order.id,
		order_number: orderNumber(order.id),
		order_status: order.status.toLowerCase(),
		ordered_at: order.createdAt,
		customer_name: p.contactName,
		customer_phone: p.contactPhone,
		station_name: p.stationName,
		station_address: p.stationAddress,
		city: p.city,
		state: p.state,
		logistics_name: p.logisticsName,
		logistics_phone: p.logisticsPhone,
		waybill_number: p.waybillNumber ?? null,
	};
};
