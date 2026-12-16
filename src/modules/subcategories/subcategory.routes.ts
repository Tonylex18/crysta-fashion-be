import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { optionalAuthenticate } from "../../shared/middleware/optional-authenticate";
import { createSubcategory, deleteSubcategory, getAllSubcategories } from "./subcategory.controller";
import multer from "../../utils/multer/multer";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireReauth } from "../../shared/middleware/require-reauth";

const subcategoryRoutes = express.Router();

subcategoryRoutes.get("/get-all-subcategories", optionalAuthenticate, getAllSubcategories);
subcategoryRoutes.post(
  "/create-subcategory",
  authenticate,
  authorizeRoles([Role.ADMIN]),
  multer.upload.single("image_url"),
  createSubcategory
);
subcategoryRoutes.delete("/delete-subcategory/:id", authenticate, authorizeRoles([Role.ADMIN]), requireReauth, deleteSubcategory);

export default subcategoryRoutes;
