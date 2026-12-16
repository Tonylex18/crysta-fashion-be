import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import {
  createFlashSale,
  deleteFlashSale,
  getActiveFlashSale,
  listFlashSales,
  updateFlashSale,
} from "./flash-sale.controller";
import { requireReauth } from "../../shared/middleware/require-reauth";

const flashSaleRoutes = express.Router();

flashSaleRoutes.get("/active", getActiveFlashSale);
flashSaleRoutes.get("/", authenticate, authorizeRoles([Role.ADMIN]), listFlashSales);
flashSaleRoutes.post("/", authenticate, authorizeRoles([Role.ADMIN]), createFlashSale);
flashSaleRoutes.put("/:id", authenticate, authorizeRoles([Role.ADMIN]), updateFlashSale);
flashSaleRoutes.delete("/:id", authenticate, authorizeRoles([Role.ADMIN]), requireReauth, deleteFlashSale);

export default flashSaleRoutes;
