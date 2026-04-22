import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { requireAdmin } from "../../shared/middleware/require-admin";
import {
  deleteShippingRateController,
  getDefaultShippingFeeController,
  getShippingFee,
  getShippingPreviewController,
  getShippingSettingsController,
  listShippingRatesController,
  updateShippingSettingsController,
  upsertShippingRateController,
} from "./shipping.controller";

const shippingRoutes = express.Router();

// Public
shippingRoutes.get("/fee", getShippingFee);
shippingRoutes.get("/default-fee", getDefaultShippingFeeController);

// Admin
shippingRoutes.get("/settings", authenticate, requireAdmin, getShippingSettingsController);
shippingRoutes.put("/settings", authenticate, requireAdmin, updateShippingSettingsController);
shippingRoutes.get("/rates", authenticate, requireAdmin, listShippingRatesController);
shippingRoutes.post("/rates", authenticate, requireAdmin, upsertShippingRateController);
shippingRoutes.delete("/rates/:id", authenticate, requireAdmin, deleteShippingRateController);
shippingRoutes.post("/preview", authenticate, requireAdmin, getShippingPreviewController);

export default shippingRoutes;
