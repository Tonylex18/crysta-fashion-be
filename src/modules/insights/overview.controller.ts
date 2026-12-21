import { Request, Response } from "express";
import { logSafeFailure } from "../personalisation/safe-log";
import { getOverview, OverviewRangeError, parseRange } from "./overview.service";

/**
 * GET /api/admin/insights/overview?from=YYYY-MM-DD&to=YYYY-MM-DD: the dashboard figures for those
 * Lagos days (both included; default the last 30 days), compared with the period just before.
 */
export const getOverviewForAdmin = async (req: Request, res: Response) => {
	let range;
	try {
		range = parseRange(req.query.from, req.query.to);
	} catch (error) {
		if (error instanceof OverviewRangeError) return res.status(400).json({ success: false, message: error.message });
		throw error;
	}
	try {
		return res.status(200).json({ success: true, data: await getOverview(range) });
	} catch (error) {
		logSafeFailure("Dashboard overview", error);
		return res.status(500).json({ success: false, message: "We couldn't load the dashboard right now." });
	}
};
