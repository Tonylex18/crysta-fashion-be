import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { listMyNotifications, markAllMyNotificationsRead, markMyNotificationRead } from "./customer-notification.controller";

/** /api/user/notifications: the signed-in customer's own notices. */
export const customerNotificationRoutes = express.Router();
customerNotificationRoutes.get("/", authenticate, listMyNotifications);
customerNotificationRoutes.post("/read-all", authenticate, markAllMyNotificationsRead);
customerNotificationRoutes.post("/:id/read", authenticate, markMyNotificationRead);
