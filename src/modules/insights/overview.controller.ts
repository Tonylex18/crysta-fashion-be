import { Request, Response } from "express";
import { logSafeFailure } from "../personalisation/safe-log";
import { buildPdf, buildXlsx, CONTENT_TYPES, exportFileName, type ExportFormat } from "./export.service";
import { exportOrders, getOverview, OverviewRangeError, parseRange } from "./overview.service";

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

/**
 * GET /api/admin/insights/export?from=&to=&format=xlsx|pdf: the dashboard figures for those Lagos
 * days plus every order placed in them (no customer details), as a download named after the range.
 */
export const exportOverviewForAdmin = async (req: Request, res: Response) => {
	const format = req.query.format;
	if (format !== "xlsx" && format !== "pdf") return res.status(400).json({ success: false, message: "Choose xlsx or pdf." });
	let range;
	try {
		range = parseRange(req.query.from, req.query.to);
	} catch (error) {
		if (error instanceof OverviewRangeError) return res.status(400).json({ success: false, message: error.message });
		throw error;
	}
	try {
		const [overview, { orders, truncated }] = await Promise.all([getOverview(range), exportOrders(range)]);
		const report = { overview, orders, truncated, generatedAt: new Date() };
		const file = format === "xlsx" ? await buildXlsx(report) : await buildPdf(report);
		res.setHeader("Content-Type", CONTENT_TYPES[format as ExportFormat]);
		res.setHeader("Content-Disposition", `attachment; filename="${exportFileName(range, format)}"`);
		res.setHeader("Cache-Control", "no-store");
		return res.status(200).send(file);
	} catch (error) {
		logSafeFailure("Dashboard export", error);
		return res.status(500).json({ success: false, message: "We couldn't create the export right now." });
	}
};
