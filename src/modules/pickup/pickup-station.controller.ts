import { Request, Response } from "express";
import { logSafeFailure } from "../personalisation/safe-log";
import { createStation, listStations, StationError, updateStation } from "./pickup-station.service";
import { listCheckoutStations } from "./pickup-checkout.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fail = (res: Response, what: string, error: unknown) => {
	if (error instanceof StationError) {
		return res.status(error.status).json({ success: false, message: error.message, ...(error.fields ? { fields: error.fields } : {}) });
	}
	logSafeFailure(`Pickup station ${what}`, error);
	return res.status(500).json({ success: false, message: "We couldn't save the pickup station right now." });
};

/** GET /api/admin/pickup-stations?state=&active=true|false */
export const listStationsForAdmin = async (req: Request, res: Response) => {
	const active = req.query.active === "true" ? true : req.query.active === "false" ? false : undefined;
	const state = typeof req.query.state === "string" ? req.query.state : undefined;
	try {
		return res.status(200).json({ success: true, data: await listStations({ state, active }) });
	} catch (error) {
		logSafeFailure("Pickup station list", error);
		return res.status(500).json({ success: false, message: "We couldn't load the pickup stations right now." });
	}
};

/** GET /api/pickup-stations: active stations by state, with each state's delivery fee (public). */
export const listStationsForCheckout = async (_req: Request, res: Response) => {
	try {
		return res.status(200).json({ success: true, data: { states: await listCheckoutStations() } });
	} catch (error) {
		logSafeFailure("Pickup station checkout list", error);
		return res.status(500).json({ success: false, message: "We couldn't load the pickup stations right now." });
	}
};

/** POST /api/admin/pickup-stations */
export const createStationForAdmin = async (req: Request, res: Response) => {
	try {
		return res.status(201).json({ success: true, data: await createStation(req.body) });
	} catch (error) {
		return fail(res, "create", error);
	}
};

/** PATCH /api/admin/pickup-stations/:id (also deactivates: { isActive: false }) */
export const updateStationForAdmin = async (req: Request, res: Response) => {
	const id = String(req.params.id || "");
	if (!UUID.test(id)) return res.status(404).json({ success: false, message: "We couldn't find that pickup station." });
	try {
		return res.status(200).json({ success: true, data: await updateStation(id, req.body) });
	} catch (error) {
		return fail(res, "update", error);
	}
};
