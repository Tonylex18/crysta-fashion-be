import express from "express";
import { authenticate } from "../../shared/middleware/authenticate";
import { addWishlistItem, getWishlist, removeWishlistItem } from "./wishlist.controller";

const wishlistRoutes = express.Router();

wishlistRoutes.get("/", authenticate, getWishlist);
wishlistRoutes.post("/items", authenticate, addWishlistItem);
wishlistRoutes.delete("/items/:product_id", authenticate, removeWishlistItem);

export default wishlistRoutes;
