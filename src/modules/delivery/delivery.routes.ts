import { Router } from "express";
import { getDeliveryQuote } from "./delivery.controller";

const deliveryRoutes = Router();

deliveryRoutes.post("/quote", getDeliveryQuote);

export default deliveryRoutes;
