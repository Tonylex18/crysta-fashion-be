import { Request, Response } from "express";
import { logSafeFailure } from "../personalisation/safe-log";
import { mapOrder } from "../customers/order.controller";
import { prisma } from "../../utils/prisma";
import { dispatchOrder, markCollected, markReadyForPickup, PickupOrderError, pickupLabel } from "./pickup-order.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = "We couldn't find that pickup order.";

const fail = (res: Response, what: string, error: unknown) => {
	if (error instanceof PickupOrderError) {
		return res.status(error.status).json({ success: false, message: error.message, ...(error.fields ? { fields: error.fields } : {}) });
	}
	logSafeFailure(`Pickup order ${what}`, error);
	return res.status(500).json({ success: false, message: "We couldn't update the order right now." });
};

// The order as the admin order page shows it, after a step.
const respondWithOrder = async (res: Response, orderId: string) => {
	const order = await prisma.order.findUniqueOrThrow({
		where: { id: orderId },
		include: { items: true, address: true, pickup: true, totals: true, payment: true, user: { select: { id: true, name: true, email: true } } },
	});
	return res.status(200).json({ success: true, data: mapOrder(order) });
};

const step = (what: string, run: (id: string, body: unknown) => Promise<unknown>) => async (req: Request, res: Response) => {
	const id = String(req.params.id || "");
	if (!UUID.test(id)) return res.status(404).json({ success: false, message: NOT_FOUND });
	try {
		await run(id, req.body);
		return await respondWithOrder(res, id);
	} catch (error) {
		return fail(res, what, error);
	}
};

/** POST /api/admin/pickup-orders/:id/dispatch { driver_name, driver_phone, waybill_number? } */
export const dispatchPickupOrder = step("dispatch", (id, body) => dispatchOrder(id, body));
/** POST /api/admin/pickup-orders/:id/ready */
export const readyPickupOrder = step("ready", (id) => markReadyForPickup(id));
/** POST /api/admin/pickup-orders/:id/collected */
export const collectedPickupOrder = step("collected", (id) => markCollected(id));

/** GET /api/admin/pickup-orders/:id/label */
export const pickupOrderLabel = async (req: Request, res: Response) => {
	const id = String(req.params.id || "");
	if (!UUID.test(id)) return res.status(404).json({ success: false, message: NOT_FOUND });
	try {
		return res.status(200).json({ success: true, data: await pickupLabel(id) });
	} catch (error) {
		if (error instanceof PickupOrderError) return fail(res, "label", error);
		logSafeFailure("Pickup order label", error);
		return res.status(500).json({ success: false, message: "We couldn't load the label right now." });
	}
};
