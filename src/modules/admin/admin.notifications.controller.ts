import { Request, Response } from "express";
import {
  getAdminNotificationPreferences,
  listAdminNotifications,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  updateAdminNotificationPreferences,
} from "../notifications/admin-notification.service";
import { Role } from "../../shared/enums/user-role.enum";
import { prisma } from "../../utils/prisma";
import { passwordConfirmedUntil } from "../../utils/auth-session";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const requireAdminUser = (req: Request, res: Response) => {
  if (!req.user?.id) {
    res.status(401).json({ message: "Unauthorized" });
    return null;
  }
  if (req.user.role !== Role.ADMIN) {
    res.status(403).json({ message: "Forbidden" });
    return null;
  }
  return req.user.id;
};

export const getAdminProfile = async (req: Request, res: Response) => {
  const userId = requireAdminUser(req, res);
  if (!userId) return;

  const admin = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      createdAt: true,
    },
  });

  if (!admin) {
    return res.status(404).json({ message: "Admin not found" });
  }

  return res.status(200).json({
    id: admin.id,
    email: admin.email,
    name: admin.name,
    created_at: admin.createdAt,
    // Until when this session's password check lasts (null: sensitive actions will ask for it).
    // The admin app reads it after a reload; the server decides on every sensitive request.
    reauthUntil: req.user?.sid ? await passwordConfirmedUntil(userId, req.user.sid) : null,
  });
};

export const getNotifications = async (req: Request, res: Response) => {
  try {
    const userId = requireAdminUser(req, res);
    if (!userId) return;

    const result = await listAdminNotifications(userId);
    return res.status(200).json(result);
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch notifications" });
  }
};

export const readNotification = async (req: Request, res: Response) => {
  try {
    const userId = requireAdminUser(req, res);
    if (!userId) return;

    const { id } = req.params;
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ message: "Invalid notification id" });
    }

    const updated = await markAdminNotificationRead(userId, id);
    if (!updated) {
      return res.status(404).json({ message: "Notification not found" });
    }

    return res.status(200).json({ success: true, message: "Notification marked as read" });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to update notification" });
  }
};

export const readAllNotifications = async (req: Request, res: Response) => {
  try {
    const userId = requireAdminUser(req, res);
    if (!userId) return;

    await markAllAdminNotificationsRead(userId);
    return res.status(200).json({ success: true, message: "All notifications marked as read" });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to update notifications" });
  }
};

export const getNotificationPreferences = async (req: Request, res: Response) => {
  try {
    const userId = requireAdminUser(req, res);
    if (!userId) return;

    const preferences = await getAdminNotificationPreferences(userId);
    return res.status(200).json({ preferences });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch preferences" });
  }
};

export const saveNotificationPreferences = async (req: Request, res: Response) => {
  try {
    const userId = requireAdminUser(req, res);
    if (!userId) return;

    const preferences = await updateAdminNotificationPreferences(userId, {
      new_orders: req.body?.new_orders,
      low_stock_alerts: req.body?.low_stock_alerts,
      customer_messages: req.body?.customer_messages,
      weekly_reports: req.body?.weekly_reports,
    });

    return res.status(200).json({
      success: true,
      message: "Notification preferences updated",
      preferences,
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to save preferences" });
  }
};
