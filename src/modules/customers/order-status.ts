import { OrderStatus } from "../../generated/prisma/client";

// Allowed next steps for each order status, by delivery method. DELIVERED, COLLECTED and
// CANCELLED are final. Once an order has left (shipped or dispatched) it can't be cancelled here:
// it needs a return first.

// Home delivery to an address (switched off for launch, kept for when it returns).
const HOME_DELIVERY_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
	[OrderStatus.PENDING_FULFILLMENT]: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
	[OrderStatus.PROCESSING]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
	[OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
	[OrderStatus.DELIVERED]: [],
	[OrderStatus.CANCELLED]: [],
	[OrderStatus.DISPATCHED]: [],
	[OrderStatus.READY_FOR_PICKUP]: [],
	[OrderStatus.COLLECTED]: [],
};

// Pickup at a park: the driver takes it to the station, the station says it's ready, the
// customer collects it.
const PICKUP_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
	[OrderStatus.PENDING_FULFILLMENT]: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
	[OrderStatus.PROCESSING]: [OrderStatus.DISPATCHED, OrderStatus.CANCELLED],
	[OrderStatus.DISPATCHED]: [OrderStatus.READY_FOR_PICKUP],
	[OrderStatus.READY_FOR_PICKUP]: [OrderStatus.COLLECTED],
	[OrderStatus.COLLECTED]: [],
	[OrderStatus.CANCELLED]: [],
	[OrderStatus.SHIPPED]: [],
	[OrderStatus.DELIVERED]: [],
};

/** The pickup steps: each has its own admin action (dispatch needs the driver's details). */
export const PICKUP_STEPS: ReadonlySet<OrderStatus> = new Set([
	OrderStatus.DISPATCHED,
	OrderStatus.READY_FOR_PICKUP,
	OrderStatus.COLLECTED,
]);

export const nextOrderStatuses = (from: OrderStatus, isPickup: boolean) =>
	(isPickup ? PICKUP_TRANSITIONS : HOME_DELIVERY_TRANSITIONS)[from] ?? [];

export const canTransitionOrder = (from: OrderStatus, to: OrderStatus, isPickup: boolean) =>
	nextOrderStatuses(from, isPickup).includes(to);

export const transitionErrorMessage = (from: OrderStatus, to: OrderStatus, isPickup: boolean) => {
	// Same words as the admin status dropdown.
	const label = (status: OrderStatus) =>
		status === OrderStatus.PENDING_FULFILLMENT ? "pending" : status.replace(/_/g, " ").toLowerCase();
	const next = nextOrderStatuses(from, isPickup);
	return next.length
		? `Can't change a ${label(from)} order to ${label(to)}. Allowed: ${next.map(label).join(", ")}`
		: `This order is ${label(from)} and can't be changed`;
};

/** The short order number shown to customers and on labels: the last 8 characters of the id. */
export const orderNumber = (orderId: string) => orderId.slice(-8).toUpperCase();
