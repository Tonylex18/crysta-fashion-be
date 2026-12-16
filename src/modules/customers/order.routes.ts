import express from "express";
import { authenticateVerified } from "../../shared/middleware/require-verified-email";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireReauth, requireReauthForAdmins } from "../../shared/middleware/require-reauth";
import {
  cancelOrder,
  getOrderById,
  getOrderByReference,
  listOrders,
  updateOrderStatus,
  updatePaymentStatus,
} from "./order.controller";

const orderRoutes = express.Router();

// Order reads include customers' names, emails and addresses: admins must confirm their password.
orderRoutes.get("/", authenticateVerified, requireReauthForAdmins, listOrders);
orderRoutes.get("/get-all-orders", authenticateVerified, requireReauthForAdmins, listOrders);
orderRoutes.put("/update-order-status/:id", authenticateVerified, authorizeRoles([Role.ADMIN]), updateOrderStatus);
orderRoutes.put("/update-payment-status/:id", authenticateVerified, authorizeRoles([Role.ADMIN]), requireReauth, updatePaymentStatus);
orderRoutes.post("/:id/cancel", authenticateVerified, authorizeRoles([Role.ADMIN]), requireReauth, cancelOrder);
orderRoutes.get("/by-reference/:reference", authenticateVerified, requireReauthForAdmins, getOrderByReference);
orderRoutes.get("/:id", authenticateVerified, requireReauthForAdmins, getOrderById);

export default orderRoutes;
