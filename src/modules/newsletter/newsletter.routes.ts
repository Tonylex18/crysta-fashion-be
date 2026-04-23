import express from "express";
import { subscribeNewsletter } from "./newsletter.controller";

const newsletterRoutes = express.Router();

newsletterRoutes.post("/subscribe", subscribeNewsletter);

export default newsletterRoutes;
