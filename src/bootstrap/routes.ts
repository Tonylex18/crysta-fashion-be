import { Application } from "express";
import globalErrorHandler from "../utils/global-error/global-error.handler";
import userRoutes from "../modules/customers/customer.routes";
import orderRoutes from "../modules/customers/order.routes";
import ProductRoutes from "../modules/products/product.routes";
import categoryRoutes from "../modules/categories/category.routes";
import subcategoryRoutes from "../modules/subcategories/subcategory.routes";
import CartRoutes from "../modules/cart/cart.routes";
import checkoutRoutes from "../modules/checkout/checkout.routes";
import paymentsRoutes from "../modules/payments/payments.routes";
import adminRoutes from "../modules/admin/admin.routes";
import wishlistRoutes from "../modules/wishlist/wishlist.routes";
import shippingRoutes from "../modules/shipping/shipping.routes";
import locationsRoutes from "../modules/locations/locations.routes";
import reviewRoutes from "../modules/reviews/review.routes";
import flashSaleRoutes from "../modules/flash-sales/flash-sale.routes";
import contactRoutes from "../modules/contact/contact.routes";
import newsletterRoutes from "../modules/newsletter/newsletter.routes";
import { adminContentRoutes, publicContentRoutes } from "../modules/content/content.routes";
import { adminInsightsRoutes, publicActivityRoutes } from "../modules/insights/activity-insights.routes";
import { adminPickupOrderRoutes, adminPickupStationRoutes, publicPickupStationRoutes } from "../modules/pickup/pickup.routes";
import { customerNotificationRoutes } from "../modules/notifications/customer-notification.routes";

const handleRoutes = (app: Application) => {
	// health check
	app.get("/health", (req, res) => {
		res.status(200).json({
			status: "success",
			message: "Server is up and running",
		});
	});

    // user routes
    app.use("/api/user/notifications", customerNotificationRoutes)
    app.use("/api/user", userRoutes)
    app.use("/api/cart", CartRoutes)
    app.use("/api/checkout", checkoutRoutes)
    app.use("/api/orders", orderRoutes)
	app.use("/api/products", ProductRoutes)
	app.use("/api/categories", categoryRoutes)
	app.use("/api/subcategories", subcategoryRoutes)
	app.use("/api/shipping", shippingRoutes)
	app.use("/api/locations", locationsRoutes)
	app.use("/api/payments", paymentsRoutes)
	app.use("/api/wishlist", wishlistRoutes)
	app.use("/api/reviews", reviewRoutes)
	app.use("/api/flash-sales", flashSaleRoutes)
	app.use("/api/contact", contactRoutes)
	app.use("/api/newsletter", newsletterRoutes)
	app.use("/api/content", publicContentRoutes)
	app.use("/api/activity", publicActivityRoutes)
	app.use("/api/pickup-stations", publicPickupStationRoutes)
	// admin routes
	app.use("/api/admin/content", adminContentRoutes)
	app.use("/api/admin/insights", adminInsightsRoutes)
	app.use("/api/admin/pickup-stations", adminPickupStationRoutes)
	app.use("/api/admin/pickup-orders", adminPickupOrderRoutes)
	app.use("/api/admin", adminRoutes)

	app.use(globalErrorHandler);
};

export { handleRoutes };
