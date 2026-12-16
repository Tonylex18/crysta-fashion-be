import express from "express";
import { subscribeNewsletter } from "./newsletter.controller";
import { emailSendGuards } from "../../bootstrap/rate-limiting";

const newsletterRoutes = express.Router();

newsletterRoutes.post("/subscribe", ...emailSendGuards("newsletter"), subscribeNewsletter);

export default newsletterRoutes;
