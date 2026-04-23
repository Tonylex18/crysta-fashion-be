import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { Role } from "../../shared/enums/user-role.enum";

export const DEFAULT_ADMIN_NOTIFICATION_PREFERENCES = {
  newOrders: true,
  lowStockAlerts: true,
  customerMessages: true,
  weeklyReports: true,
};

export type AdminNotificationChannel = keyof typeof DEFAULT_ADMIN_NOTIFICATION_PREFERENCES;

export const mapAdminNotification = (notification: any) => ({
  id: notification.id,
  type: notification.type,
  title: notification.title,
  message: notification.message,
  link: notification.link ?? undefined,
  metadata: notification.metadata ?? undefined,
  is_read: Boolean(notification.isRead),
  read_at: notification.readAt ?? undefined,
  created_at: notification.createdAt,
});

export const ensureAdminNotificationPreferences = async (userId: string) => {
  return prisma.adminNotificationPreference.upsert({
    where: { userId },
    update: {},
    create: {
      userId,
      ...DEFAULT_ADMIN_NOTIFICATION_PREFERENCES,
    },
  });
};

export const getAdminNotificationPreferences = async (userId: string) => {
  const preferences = await ensureAdminNotificationPreferences(userId);
  return {
    new_orders: preferences.newOrders,
    low_stock_alerts: preferences.lowStockAlerts,
    customer_messages: preferences.customerMessages,
    weekly_reports: preferences.weeklyReports,
  };
};

export const updateAdminNotificationPreferences = async (
  userId: string,
  payload: {
    new_orders?: boolean;
    low_stock_alerts?: boolean;
    customer_messages?: boolean;
    weekly_reports?: boolean;
  },
) => {
  const updated = await prisma.adminNotificationPreference.upsert({
    where: { userId },
    update: {
      ...(payload.new_orders !== undefined ? { newOrders: payload.new_orders } : {}),
      ...(payload.low_stock_alerts !== undefined ? { lowStockAlerts: payload.low_stock_alerts } : {}),
      ...(payload.customer_messages !== undefined ? { customerMessages: payload.customer_messages } : {}),
      ...(payload.weekly_reports !== undefined ? { weeklyReports: payload.weekly_reports } : {}),
    },
    create: {
      userId,
      newOrders: payload.new_orders ?? DEFAULT_ADMIN_NOTIFICATION_PREFERENCES.newOrders,
      lowStockAlerts: payload.low_stock_alerts ?? DEFAULT_ADMIN_NOTIFICATION_PREFERENCES.lowStockAlerts,
      customerMessages: payload.customer_messages ?? DEFAULT_ADMIN_NOTIFICATION_PREFERENCES.customerMessages,
      weeklyReports: payload.weekly_reports ?? DEFAULT_ADMIN_NOTIFICATION_PREFERENCES.weeklyReports,
    },
  });

  return {
    new_orders: updated.newOrders,
    low_stock_alerts: updated.lowStockAlerts,
    customer_messages: updated.customerMessages,
    weekly_reports: updated.weeklyReports,
  };
};

export const createAdminNotificationsForChannel = async (
  channel: AdminNotificationChannel,
  payload: {
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Prisma.InputJsonValue;
  },
) => {
  const admins = await prisma.user.findMany({
    where: { role: Role.ADMIN },
    include: { adminNotificationPreference: true },
  });

  const creates = admins
    .filter((admin) => {
      const preferences = admin.adminNotificationPreference ?? DEFAULT_ADMIN_NOTIFICATION_PREFERENCES;
      return Boolean(preferences[channel]);
    })
    .map((admin) =>
      prisma.adminNotification.create({
        data: {
          userId: admin.id,
          type: payload.type,
          title: payload.title,
          message: payload.message,
          link: payload.link,
          metadata: payload.metadata,
        },
      }),
    );

  await Promise.all(creates);
};

export const listAdminNotifications = async (userId: string, limit: number = 20) => {
  const notifications = await prisma.adminNotification.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  const unreadCount = await prisma.adminNotification.count({
    where: { userId, isRead: false },
  });

  return {
    notifications: notifications.map(mapAdminNotification),
    unread_count: unreadCount,
  };
};

export const markAdminNotificationRead = async (userId: string, notificationId: string) => {
  const notification = await prisma.adminNotification.updateMany({
    where: { id: notificationId, userId },
    data: {
      isRead: true,
      readAt: new Date(),
    },
  });

  return notification.count > 0;
};

export const markAllAdminNotificationsRead = async (userId: string) => {
  await prisma.adminNotification.updateMany({
    where: { userId, isRead: false },
    data: {
      isRead: true,
      readAt: new Date(),
    },
  });
};
