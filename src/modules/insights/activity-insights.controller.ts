import { Request, Response } from "express";
import { ActivityKind } from "../../generated/prisma/client";
import { entryKey, isKnownKey } from "../personalisation/personalisation.service";
import { logSafeFailure } from "../personalisation/safe-log";
import { countActivity, getActivityInsights, INSIGHT_PERIODS, type InsightPeriod } from "./activity-insights.service";

const KIND_BY_NAME: Record<string, ActivityKind> = {
	view: ActivityKind.VIEW,
	search: ActivityKind.SEARCH,
	category: ActivityKind.CATEGORY,
};

/**
 * Counts one event in the store-wide totals, if it points at a real product or category (or is
 * a search term that is safe to keep). Never throws: a failed count is logged by code only.
 */
export const countIfKnown = async (kind: ActivityKind, key: string) => {
	try {
		if (await isKnownKey(kind, key)) await countActivity(kind, key);
	} catch (error) {
		logSafeFailure(`Activity count ${kind.toLowerCase()}`, error);
	}
};

/**
 * POST /api/activity/events { kind: "view" | "search" | "category", id?, term? }: a guest's
 * event, counted in the store-wide totals only (nothing about the visitor is kept). A term that
 * might be personal, or an id for nothing real, is accepted with 204 and not counted.
 */
export const recordGuestEvent = async (req: Request, res: Response) => {
	const kind = KIND_BY_NAME[String(req.body?.kind)];
	if (!kind) return res.status(400).json({ success: false, message: "Unknown event." });
	const key = entryKey(kind, kind === ActivityKind.SEARCH ? { term: req.body?.term } : { id: req.body?.id });
	if (key) await countIfKnown(kind, key);
	return res.status(204).end();
};

/** GET /api/admin/insights/activity?days=7|30|90 (default 30). Admin only; aggregate totals. */
export const getActivityInsightsForAdmin = async (req: Request, res: Response) => {
	const days = Number(req.query.days ?? 30) as InsightPeriod;
	if (!INSIGHT_PERIODS.includes(days)) {
		return res.status(400).json({ success: false, message: `Choose ${INSIGHT_PERIODS.join(", ")} days.` });
	}
	try {
		return res.status(200).json({ success: true, data: await getActivityInsights(days) });
	} catch (error) {
		logSafeFailure("Activity insights", error);
		return res.status(500).json({ success: false, message: "We couldn't load activity insights right now." });
	}
};
