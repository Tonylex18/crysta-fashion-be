import express from "express"
import { adminController } from "./admin.controller"
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import {
  getAdminProfile,
  getNotificationPreferences,
  getNotifications,
  readAllNotifications,
  readNotification,
  saveNotificationPreferences,
} from "./admin.notifications.controller";

const adminRoutes = express.Router()

// Only an authenticated ADMIN can create another admin. Bootstrap the first admin with `npm run create-admin`.
adminRoutes.post('/admin-signup', authenticate, authorizeRoles([Role.ADMIN]), adminController.AdminSignUP)
adminRoutes.post('/admin-login', adminController.AdminLogin)
adminRoutes.post('/verify-admin-mail', adminController.verifyEmail)
adminRoutes.post('/request-new-otp', adminController.requestNewOTP)
adminRoutes.post('/refresh-token', adminController.refreshToken)
adminRoutes.get('/profile', authenticate, getAdminProfile)
adminRoutes.get('/notifications', authenticate, getNotifications)
adminRoutes.post('/notifications/read-all', authenticate, readAllNotifications)
adminRoutes.post('/notifications/:id/read', authenticate, readNotification)
adminRoutes.get('/notification-preferences', authenticate, getNotificationPreferences)
adminRoutes.put('/notification-preferences', authenticate, saveNotificationPreferences)
adminRoutes.post('/admin-signout', authenticate, adminController.adminSignout)

export default adminRoutes;
