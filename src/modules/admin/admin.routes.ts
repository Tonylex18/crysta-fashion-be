import express from "express"
import { adminController } from "./admin.controller"
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireTrustedOrigin } from "../../utils/auth-session";
import { requireReauth } from "../../shared/middleware/require-reauth";
import { emailSendGuards } from "../../bootstrap/rate-limiting";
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
adminRoutes.post('/admin-signup', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, adminController.AdminSignUP)
adminRoutes.post('/admin-login', adminController.AdminLogin)
adminRoutes.post('/verify-admin-mail', adminController.verifyEmail)
adminRoutes.post('/request-new-otp', ...emailSendGuards("otp_resend"), adminController.requestNewOTP)
adminRoutes.get('/profile', authenticate, authorizeRoles([Role.ADMIN]), getAdminProfile)
adminRoutes.get('/notifications', authenticate, authorizeRoles([Role.ADMIN]), getNotifications)
adminRoutes.post('/notifications/read-all', authenticate, authorizeRoles([Role.ADMIN]), readAllNotifications)
adminRoutes.post('/notifications/:id/read', authenticate, authorizeRoles([Role.ADMIN]), readNotification)
adminRoutes.get('/notification-preferences', authenticate, authorizeRoles([Role.ADMIN]), getNotificationPreferences)
adminRoutes.put('/notification-preferences', authenticate, authorizeRoles([Role.ADMIN]), saveNotificationPreferences)

// Cookie routes (the refresh cookie is scoped to /api/admin/auth). SameSite=Strict plus an Origin check.
adminRoutes.post('/auth/refresh', requireTrustedOrigin, adminController.refreshToken)
adminRoutes.post('/auth/signout', requireTrustedOrigin, adminController.adminSignout)
// Two-step sign-in, after the password (admin-login returns a challenge token, not a session).
adminRoutes.post('/auth/2fa/setup', requireTrustedOrigin, adminController.startTwoFactorSetup)
adminRoutes.post('/auth/2fa/enable', requireTrustedOrigin, adminController.confirmTwoFactorSetup)
adminRoutes.post('/auth/2fa/verify', requireTrustedOrigin, adminController.verifyTwoFactor)
adminRoutes.get('/2fa', authenticate, authorizeRoles([Role.ADMIN]), adminController.getTwoFactorStatus)
adminRoutes.post('/2fa/recovery-codes', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, adminController.regenerateRecoveryCodes)

// Step-up: confirm the password to get a short-lived grant for sensitive actions.
adminRoutes.post('/auth/reauth', requireTrustedOrigin, authenticate, authorizeRoles([Role.ADMIN]), adminController.adminReauth)

export default adminRoutes;
