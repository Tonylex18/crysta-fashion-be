import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { paystackWebhook, verifyPayment } from "./payments.controller";

const paymentsRoutes = express.Router();

paymentsRoutes.post("/paystack/webhook", paystackWebhook);
paymentsRoutes.get("/verify/:reference", authenticate, verifyPayment);

export default paymentsRoutes;
