import express from "express";
import { userController } from "./customer.controller";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireTrustedOrigin } from "../../utils/auth-session";
import { requireReauth } from "../../shared/middleware/require-reauth";
import { activityLimiter, emailSendGuards, passwordCheckLimiter, phoneSendGuards, phoneVerifyGuards } from "../../bootstrap/rate-limiting";
import { requireTurnstile } from "../../shared/middleware/require-turnstile";
import { requestPasswordReset, resetPassword } from "./password-reset.controller";
import { changePhone, loadCustomerPhone, sendPhoneCode, verifyPhoneCode } from "./phone-verification.controller";
import { clearActivity, getBasedOnSearchForUser, getPersonalisation, getRecentlyViewedForUser, getRecommendedForUser, mergeActivity, recordCategoryVisit, recordProductView, recordSearch, updatePersonalisation } from "../personalisation/personalisation.controller";

const userRoutes = express.Router();

userRoutes.post('/sign-up', ...emailSendGuards("signup"), userController.UserSignUP)
userRoutes.post('/verify-user-mail', userController.verifyEmail)
userRoutes.post('/request-new-otp', ...emailSendGuards("otp_resend"), userController.requestNewOTP)
userRoutes.get('/get-all-users', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, userController.getAllUsers)
userRoutes.get('/get-a-user/:id', authenticate, authorizeRoles([Role.ADMIN]), requireReauth, userController.getaUser)
userRoutes.post('/login', requireTurnstile("login"), userController.UserLogin)
userRoutes.post('/forgot-password', ...emailSendGuards("password_reset"), requestPasswordReset)
userRoutes.post('/reset-password', resetPassword)
userRoutes.get('/profile', authenticate, userController.getUserProfile)
userRoutes.put('/update-password', authenticate, userController.updateUserPassword)
// Phone verification (SMS). Changing the number needs the password and resets verification.
userRoutes.put('/phone', authenticate, passwordCheckLimiter, changePhone)
userRoutes.post('/phone/send-code', authenticate, loadCustomerPhone, ...phoneSendGuards, sendPhoneCode)
userRoutes.post('/phone/verify', authenticate, loadCustomerPhone, ...phoneVerifyGuards, verifyPhoneCode)
// Cookie routes (the refresh cookie is scoped to /api/user/auth). SameSite=Strict plus an Origin check.
userRoutes.post('/auth/refresh', requireTrustedOrigin, userController.refreshToken)
userRoutes.post('/auth/signout', requireTrustedOrigin, userController.userSignout)
userRoutes.post('/delivery-information', authenticate, userController.addDeliveryInformation)
userRoutes.get('/get-delivery-details', authenticate, userController.getDeliveryInformation)
userRoutes.put('/update-delivery-information', authenticate, userController.updateDeliveryInformation)
userRoutes.get('/addresses', authenticate, userController.getSavedAddresses)
userRoutes.post('/addresses', authenticate, userController.saveAddress)
// Personalisation (recently viewed). Only kept with consent; turning it off or clearing needs no re-auth.
userRoutes.get('/personalisation', authenticate, getPersonalisation)
userRoutes.put('/personalisation', authenticate, activityLimiter, updatePersonalisation)
userRoutes.post('/activity/views', authenticate, activityLimiter, recordProductView)
userRoutes.post('/activity/searches', authenticate, activityLimiter, recordSearch)
userRoutes.post('/activity/categories', authenticate, activityLimiter, recordCategoryVisit)
userRoutes.post('/activity/merge', authenticate, activityLimiter, mergeActivity)
userRoutes.get('/activity/recently-viewed', authenticate, getRecentlyViewedForUser)
userRoutes.get('/activity/based-on-search', authenticate, getBasedOnSearchForUser)
userRoutes.get('/activity/recommended', authenticate, getRecommendedForUser)
userRoutes.delete('/activity', authenticate, activityLimiter, clearActivity)

export default userRoutes;
