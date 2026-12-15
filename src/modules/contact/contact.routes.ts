import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { authorizeRoles } from "../../shared/middleware/auth-user-roles.middleware";
import { Role } from "../../shared/enums/user-role.enum";
import { createContactMessage, listContactMessages, updateContactMessageStatus } from "./contact.controller";
import { emailSendGuards } from "../../bootstrap/rate-limiting";

const contactRoutes = express.Router();

contactRoutes.post("/", ...emailSendGuards("contact"), createContactMessage);
contactRoutes.get("/", authenticate, authorizeRoles([Role.ADMIN]), listContactMessages);
contactRoutes.patch("/:id/status", authenticate, authorizeRoles([Role.ADMIN]), updateContactMessageStatus);

export default contactRoutes;
