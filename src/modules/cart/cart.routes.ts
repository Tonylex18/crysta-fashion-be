import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { addCartItem, clearCart, getCart, removeCartItem, updateCartItem } from "./cart.controller";

const CartRoutes = express.Router();

CartRoutes.get("/", authenticate, getCart);
CartRoutes.post("/items", authenticate, addCartItem);
CartRoutes.put("/items/:product_id", authenticate, updateCartItem);
CartRoutes.delete("/items/:product_id", authenticate, removeCartItem);
CartRoutes.delete("/", authenticate, clearCart);

export default CartRoutes;
