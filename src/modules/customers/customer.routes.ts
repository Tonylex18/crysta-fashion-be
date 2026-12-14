import express from "express";
import { userController } from "./customer.controller";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";

const userRoutes = express.Router();

userRoutes.post('/sign-up', userController.UserSignUP)
userRoutes.post('/verify-user-mail', userController.verifyEmail)
userRoutes.post('/request-new-otp', userController.requestNewOTP)
userRoutes.get('/get-all-users', authenticate, authorizeRoles([Role.ADMIN]), userController.getAllUsers)
userRoutes.get('/get-a-user/:id', authenticate, authorizeRoles([Role.ADMIN]), userController.getaUser)
userRoutes.post('/login', userController.UserLogin)
userRoutes.get('/profile', authenticate, userController.getUserProfile)
userRoutes.put('/update-password', authenticate, userController.updateUserPassword)
userRoutes.post('/refresh-token', userController.refreshToken)
userRoutes.post('/signout', authenticate, userController.userSignout)
userRoutes.post('/delivery-information', authenticate, userController.addDeliveryInformation)
userRoutes.get('/get-delivery-details', authenticate, userController.getDeliveryInformation)
userRoutes.put('/update-delivery-information', authenticate, userController.updateDeliveryInformation)
userRoutes.get('/addresses', authenticate, userController.getSavedAddresses)
userRoutes.post('/addresses', authenticate, userController.saveAddress)

export default userRoutes;
