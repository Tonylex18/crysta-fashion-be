import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { activityEventLimiter } from "../../bootstrap/rate-limiting";
import { getActivityInsightsForAdmin, recordGuestEvent } from "./activity-insights.controller";

/** /api/activity: guests' events, counted in store-wide totals only. */
export const publicActivityRoutes = express.Router();
publicActivityRoutes.post("/events", activityEventLimiter, recordGuestEvent);

/** /api/admin/insights: aggregate activity totals (no per-shopper data). */
export const adminInsightsRoutes = express.Router();
adminInsightsRoutes.get("/activity", authenticate, authorizeRoles([Role.ADMIN]), getActivityInsightsForAdmin);
