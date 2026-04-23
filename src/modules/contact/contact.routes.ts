import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { createContactMessage, listContactMessages, updateContactMessageStatus } from "./contact.controller";

const contactRoutes = express.Router();

contactRoutes.post("/", createContactMessage);
contactRoutes.get("/", authenticate, listContactMessages);
contactRoutes.patch("/:id/status", authenticate, updateContactMessageStatus);

export default contactRoutes;
