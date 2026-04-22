import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import {
  createReview,
  listAdminReviews,
  listMyReviews,
  listPendingReviews,
  listProductReviews,
  updateReview,
} from "./review.controller";

const reviewRoutes = express.Router();

reviewRoutes.get("/product/:productId", listProductReviews);
reviewRoutes.get("/me", authenticate, listMyReviews);
reviewRoutes.get("/me/pending", authenticate, listPendingReviews);
reviewRoutes.post("/", authenticate, createReview);
reviewRoutes.put("/:id", authenticate, updateReview);
reviewRoutes.get("/admin/all", authenticate, authorizeRoles([Role.ADMIN]), listAdminReviews);

export default reviewRoutes;
