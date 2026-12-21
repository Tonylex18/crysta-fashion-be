import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { requireAdmin } from "../../shared/middleware/require-admin";
import { requireReauth } from "../../shared/middleware/require-reauth";
import { createStationForAdmin, listStationsForAdmin, updateStationForAdmin } from "./pickup-station.controller";

/**
 * /api/admin/pickup-stations. A station decides where parcels go, so adding or changing one
 * needs a recent password check. There is no delete: stations are deactivated.
 */
export const adminPickupStationRoutes = express.Router();
adminPickupStationRoutes.get("/", authenticate, requireAdmin, listStationsForAdmin);
adminPickupStationRoutes.post("/", authenticate, requireAdmin, requireReauth, createStationForAdmin);
adminPickupStationRoutes.patch("/:id", authenticate, requireAdmin, requireReauth, updateStationForAdmin);
