import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { logSafeFailure } from "../personalisation/safe-log";

// The signed-in customer's own notices (order dispatched, ready for pickup). A customer only
// ever reads or marks their own: every query is scoped to req.user.id.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_LIMIT = 50;

/** GET /api/user/notifications: the latest 50, newest first, and how many are unread. */
export const listMyNotifications = async (req: Request, res: Response) => {
	const userId = req.user?.id;
	if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
	try {
		const [rows, unread] = await Promise.all([
			prisma.customerNotification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: LIST_LIMIT }),
			prisma.customerNotification.count({ where: { userId, isRead: false } }),
		]);
		return res.status(200).json({
			success: true,
			data: {
				unread_count: unread,
				notifications: rows.map((n) => ({
					id: n.id,
					type: n.type,
					title: n.title,
					message: n.message,
					link: n.link,
					order_id: n.orderId,
					is_read: n.isRead,
					created_at: n.createdAt,
				})),
			},
		});
	} catch (error) {
		logSafeFailure("Customer notifications list", error);
		return res.status(500).json({ success: false, message: "We couldn't load your notifications right now." });
	}
};

/** POST /api/user/notifications/:id/read */
export const markMyNotificationRead = async (req: Request, res: Response) => {
	const userId = req.user?.id;
	if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
	const id = String(req.params.id || "");
	if (!UUID.test(id)) return res.status(404).json({ success: false, message: "Notification not found" });
	try {
		const found = await prisma.customerNotification.findFirst({ where: { id, userId }, select: { id: true } });
		if (!found) return res.status(404).json({ success: false, message: "Notification not found" });
		await prisma.customerNotification.updateMany({ where: { id, userId, isRead: false }, data: { isRead: true, readAt: new Date() } });
		return res.status(200).json({ success: true });
	} catch (error) {
		logSafeFailure("Customer notification read", error);
		return res.status(500).json({ success: false, message: "We couldn't update your notifications right now." });
	}
};

/** POST /api/user/notifications/read-all */
export const markAllMyNotificationsRead = async (req: Request, res: Response) => {
	const userId = req.user?.id;
	if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
	try {
		await prisma.customerNotification.updateMany({ where: { userId, isRead: false }, data: { isRead: true, readAt: new Date() } });
		return res.status(200).json({ success: true });
	} catch (error) {
		logSafeFailure("Customer notifications read all", error);
		return res.status(500).json({ success: false, message: "We couldn't update your notifications right now." });
	}
};
