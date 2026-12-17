import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { requireReauth } from "../../shared/middleware/require-reauth";
import { Role } from "../../shared/enums/user-role.enum";
import multer from "../../utils/multer/multer";
import * as admin from "./content.admin.controller";
import * as site from "./content.public.controller";

/** Public, read-only: published content (drafts only with a valid preview token). */
export const publicContentRoutes = express.Router();
publicContentRoutes.get("/settings", site.getSettings);
publicContentRoutes.get("/faqs", site.getFaqs);
publicContentRoutes.get("/home-sections", site.getHomeSections);
publicContentRoutes.get("/pages/:slug", site.getPage);

/** Admin only. Deletes also need a re-auth grant (confirm password). */
export const adminContentRoutes = express.Router();
adminContentRoutes.use(authenticate, authorizeRoles([Role.ADMIN]));

adminContentRoutes.get("/settings", admin.listSettings);
adminContentRoutes.put("/settings/:key", admin.saveSettingDraft);
adminContentRoutes.post("/settings/:key/publish", admin.publishSetting);

adminContentRoutes.get("/pages", admin.listPages);
adminContentRoutes.post("/pages", admin.createPage);
adminContentRoutes.get("/pages/:id", admin.getPage);
adminContentRoutes.put("/pages/:id", admin.updatePage);
adminContentRoutes.post("/pages/:id/publish", admin.publishPage);
adminContentRoutes.post("/pages/:id/unpublish", admin.unpublishPage);
adminContentRoutes.delete("/pages/:id", requireReauth, admin.deletePage);

adminContentRoutes.get("/faqs", admin.listFaqs);
adminContentRoutes.post("/faqs", admin.createFaq);
adminContentRoutes.put("/faqs/order", admin.reorderFaqs);
adminContentRoutes.put("/faqs/:id", admin.updateFaq);
adminContentRoutes.post("/faqs/:id/publish", admin.publishFaq);
adminContentRoutes.post("/faqs/:id/unpublish", admin.unpublishFaq);
adminContentRoutes.delete("/faqs/:id", requireReauth, admin.deleteFaq);

adminContentRoutes.get("/home-sections", admin.listSections);
adminContentRoutes.put("/home-sections/order", admin.reorderSections);
adminContentRoutes.put("/home-sections/:id", admin.saveSectionDraft);
adminContentRoutes.post("/home-sections/:id/publish", admin.publishSection);
adminContentRoutes.patch("/home-sections/:id/visibility", admin.setSectionVisibility);

adminContentRoutes.post("/images", ...multer.upload.single("image"), admin.uploadContentImage);
adminContentRoutes.post("/preview-token", admin.createPreviewToken);
adminContentRoutes.get("/audit", admin.listAudit);
