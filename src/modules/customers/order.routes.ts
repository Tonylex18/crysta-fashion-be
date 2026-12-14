import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import {
  cancelOrder,
  getOrderById,
  getOrderByReference,
  listOrders,
  updateOrderStatus,
  updatePaymentStatus,
} from "./order.controller";

const orderRoutes = express.Router();

orderRoutes.get("/", authenticate, listOrders);
orderRoutes.get("/get-all-orders", authenticate, listOrders);
orderRoutes.put("/update-order-status/:id", authenticate, authorizeRoles([Role.ADMIN]), updateOrderStatus);
orderRoutes.put("/update-payment-status/:id", authenticate, authorizeRoles([Role.ADMIN]), updatePaymentStatus);
orderRoutes.post("/:id/cancel", authenticate, authorizeRoles([Role.ADMIN]), cancelOrder);
orderRoutes.get("/by-reference/:reference", authenticate, getOrderByReference);
orderRoutes.get("/:id", authenticate, getOrderById);

export default orderRoutes;
