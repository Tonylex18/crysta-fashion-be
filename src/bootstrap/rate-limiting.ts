import { Application } from "express";
import { rateLimit } from "express-rate-limit";

const MINUTE = 60 * 1000;
const isProduction = process.env.NODE_ENV === "production";

const apiLimiter = rateLimit({
	windowMs: 15 * MINUTE,
	limit: 3000,
	standardHeaders: true,
	legacyHeaders: false,
	message: "Too many requests, please try again later.",
	skip: (req) => req.method === "OPTIONS",
});

const authLimiter = rateLimit({
	windowMs: 15 * MINUTE,
	limit: 50,
	standardHeaders: true,
	legacyHeaders: false,
	message: "Too many authentication attempts, please try again later.",
	skipSuccessfulRequests: false,
});

const handleRateLimiting = (app: Application) => {
	if (!isProduction) {
		return;
	}

	app.use("/api", apiLimiter);
	app.use("/api/user/login", authLimiter);
	app.use("/api/user/sign-up", authLimiter);
	app.use("/api/user/verify-user-mail", authLimiter);
	app.use("/api/user/request-new-otp", authLimiter);
	app.use("/api/user/refresh-token", authLimiter);
	app.use("/api/admin/login", authLimiter);
};

export default handleRateLimiting;
