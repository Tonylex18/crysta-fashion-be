import express from "express";
import { authenticateVerified } from "../../shared/middleware/require-verified-email";
import {
	startCheckout,
	setCheckoutAddress,
	setCheckoutPickup,
	selectShippingOption,
	initializePayment,
} from "./checkout.controller";

const checkoutRoutes = express.Router();

checkoutRoutes.post("/start", authenticateVerified, startCheckout);
checkoutRoutes.post("/:id/address", authenticateVerified, setCheckoutAddress);
checkoutRoutes.post("/:id/pickup", authenticateVerified, setCheckoutPickup);
checkoutRoutes.post("/:id/select-shipping", authenticateVerified, selectShippingOption);
checkoutRoutes.post("/:id/init-payment", authenticateVerified, initializePayment);

export default checkoutRoutes;
