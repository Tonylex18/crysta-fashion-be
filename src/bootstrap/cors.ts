import cors, { CorsOptions } from "cors";
import { Application } from "express";
import logger from "../utils/logging";

const DEV_ORIGINS = ["http://localhost:5173", "http://localhost:5174"];

const normalizeOrigin = (value: string) => {
	try {
		return new URL(value.trim()).origin;
	} catch {
		return null;
	}
};

/**
 * Allowed browser origins come from the environment:
 * - FRONTEND_URL: the storefront (also used for Paystack callbacks and email links)
 * - ADMIN_URL: the admin panel
 * - CORS_EXTRA_ORIGINS: optional comma-separated extras (e.g. a www. variant)
 * Localhost dev servers are allowed only outside production.
 */
export const getAllowedOrigins = () => {
	const configured = [
		process.env.FRONTEND_URL,
		process.env.ADMIN_URL,
		...(process.env.CORS_EXTRA_ORIGINS || "").split(","),
	]
		.filter((value): value is string => Boolean(value && value.trim()))
		.map(normalizeOrigin)
		.filter((value): value is string => Boolean(value));

	const origins = process.env.NODE_ENV === "production" ? configured : [...configured, ...DEV_ORIGINS];
	return Array.from(new Set(origins));
};

const handleCors = (app: Application) => {
	const allowedOrigins = getAllowedOrigins();

	if (process.env.NODE_ENV === "production" && allowedOrigins.length === 0) {
		logger.general.error("CORS: no allowed origins configured. Set FRONTEND_URL and ADMIN_URL.");
	}

	const corsOptions: CorsOptions = {
		credentials: true,
		// Requests without an Origin header (server-to-server, Paystack webhooks) aren't
		// subject to CORS; browser requests from unlisted origins get no CORS headers.
		origin: (origin, callback) => callback(null, !origin || allowedOrigins.includes(origin)),
		methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
		allowedHeaders: ["Content-Type", "Authorization", "X-Reauth-Token", "X-Content-Preview"],
	};

	app.use(cors(corsOptions));
};

export default handleCors;
