import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import {
	startCheckout,
	setCheckoutAddress,
	selectShippingOption,
	initializePayment,
} from "./checkout.controller";

const checkoutRoutes = express.Router();

checkoutRoutes.post("/start", authenticate, startCheckout);
checkoutRoutes.post("/:id/address", authenticate, setCheckoutAddress);
checkoutRoutes.post("/:id/select-shipping", authenticate, selectShippingOption);
checkoutRoutes.post("/:id/init-payment", authenticate, initializePayment);

export default checkoutRoutes;
