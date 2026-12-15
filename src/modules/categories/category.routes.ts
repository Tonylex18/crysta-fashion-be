import express from "express";
import { categoryController } from "./category.controller";
import multer from "../../utils/multer/multer";
import { authenticate } from "../../shared/middleware/authenticate";
import { optionalAuthenticate } from "../../shared/middleware/optional-authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { requireReauth } from "../../shared/middleware/require-reauth";

const categoryRoutes = express.Router();

categoryRoutes.post("/create-category", authenticate, authorizeRoles([Role.ADMIN]), multer.upload.single('image_url'), categoryController.createCategory);
categoryRoutes.get("/get-all-categories", optionalAuthenticate, categoryController.getAllCategories);
categoryRoutes.get("/get-single-category/:id", categoryController.getCategoryById);
categoryRoutes.put("/update-category/:id", authenticate, authorizeRoles([Role.ADMIN]), categoryController.updateCategory);
categoryRoutes.delete("/delete-category/:id", authenticate, authorizeRoles([Role.ADMIN]), requireReauth, categoryController.deleteCategory);
categoryRoutes.patch("/deactivate-category/:id", authenticate, authorizeRoles([Role.ADMIN]), categoryController.deactivateCategory);
categoryRoutes.patch("/activate-category/:id", authenticate, authorizeRoles([Role.ADMIN]), categoryController.activateCategory);
categoryRoutes.get("/get-top-level-category", authenticate, authorizeRoles([Role.ADMIN]), categoryController.getTopLevelCategories);
categoryRoutes.get("/get-categories-stats", authenticate, authorizeRoles([Role.ADMIN]), categoryController.getCategoryStats);

export default categoryRoutes;


