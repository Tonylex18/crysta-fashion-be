import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { activityEventLimiter } from "../../bootstrap/rate-limiting";
import { requireReauth } from "../../shared/middleware/require-reauth";
import { getActivityInsightsForAdmin, recordGuestEvent } from "./activity-insights.controller";
import { exportOverviewForAdmin, getOverviewForAdmin } from "./overview.controller";

/** /api/activity: guests' events, counted in store-wide totals only. */
export const publicActivityRoutes = express.Router();
publicActivityRoutes.post("/events", activityEventLimiter, recordGuestEvent);

/** /api/admin/insights: aggregate activity totals (no per-shopper data) and the dashboard overview. */
export const adminInsightsRoutes = express.Router();
adminInsightsRoutes.get("/activity", authenticate, authorizeRoles([Role.ADMIN]), getActivityInsightsForAdmin);
// The overview lists orders with customer names, so it needs a recent password check like the
// orders and customers pages.
adminInsightsRoutes.get("/overview", authenticate, authorizeRoles([Role.ADMIN]), requireReauth, getOverviewForAdmin);
// The export is a file that leaves the admin app, so it needs the same recent password check.
adminInsightsRoutes.get("/export", authenticate, authorizeRoles([Role.ADMIN]), requireReauth, exportOverviewForAdmin);
