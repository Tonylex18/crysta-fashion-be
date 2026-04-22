import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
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
orderRoutes.put("/update-order-status/:id", authenticate, updateOrderStatus);
orderRoutes.put("/update-payment-status/:id", authenticate, updatePaymentStatus);
orderRoutes.post("/:id/cancel", authenticate, cancelOrder);
orderRoutes.get("/by-reference/:reference", authenticate, getOrderByReference);
orderRoutes.get("/:id", authenticate, getOrderById);

export default orderRoutes;
