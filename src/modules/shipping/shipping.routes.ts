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
import { requireReauth } from "../../shared/middleware/require-reauth";

const shippingRoutes = express.Router();

// Public
shippingRoutes.get("/fee", getShippingFee);
shippingRoutes.get("/default-fee", getDefaultShippingFeeController);

// Admin
shippingRoutes.get("/settings", authenticate, requireAdmin, getShippingSettingsController);
shippingRoutes.put("/settings", authenticate, requireAdmin, requireReauth, updateShippingSettingsController);
shippingRoutes.get("/rates", authenticate, requireAdmin, listShippingRatesController);
shippingRoutes.post("/rates", authenticate, requireAdmin, requireReauth, upsertShippingRateController);
shippingRoutes.delete("/rates/:id", authenticate, requireAdmin, requireReauth, deleteShippingRateController);
shippingRoutes.post("/preview", authenticate, requireAdmin, getShippingPreviewController);

export default shippingRoutes;
