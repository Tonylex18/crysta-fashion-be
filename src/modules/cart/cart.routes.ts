import express from "express";
import { authenticateVerified } from "../../shared/middleware/require-verified-email";
import { addCartItem, clearCart, getCart, removeCartItem, updateCartItem } from "./cart.controller";

const CartRoutes = express.Router();

CartRoutes.get("/", authenticateVerified, getCart);
CartRoutes.post("/items", authenticateVerified, addCartItem);
CartRoutes.put("/items/:item_id", authenticateVerified, updateCartItem);
CartRoutes.delete("/items/:item_id", authenticateVerified, removeCartItem);
CartRoutes.delete("/", authenticateVerified, clearCart);

export default CartRoutes;
