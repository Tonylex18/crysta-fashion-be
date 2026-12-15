import express from "express";
import { authenticateVerified } from "../../shared/middleware/require-verified-email";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireReauth } from "../../shared/middleware/require-reauth";
import {
  cancelOrder,
  getOrderById,
  getOrderByReference,
  listOrders,
  updateOrderStatus,
  updatePaymentStatus,
} from "./order.controller";

const orderRoutes = express.Router();

orderRoutes.get("/", authenticateVerified, listOrders);
orderRoutes.get("/get-all-orders", authenticateVerified, listOrders);
orderRoutes.put("/update-order-status/:id", authenticateVerified, authorizeRoles([Role.ADMIN]), updateOrderStatus);
orderRoutes.put("/update-payment-status/:id", authenticateVerified, authorizeRoles([Role.ADMIN]), requireReauth, updatePaymentStatus);
orderRoutes.post("/:id/cancel", authenticateVerified, authorizeRoles([Role.ADMIN]), requireReauth, cancelOrder);
orderRoutes.get("/by-reference/:reference", authenticateVerified, getOrderByReference);
orderRoutes.get("/:id", authenticateVerified, getOrderById);

export default orderRoutes;
