import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const MAX_PORT_RANGE = 65536;
// A blank value (e.g. copied from .env.example) counts as unset.
const optionalText = z.string().trim().optional().transform((value) => value || undefined);
const envSchema = z.object({
	NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
	PORT: z
		.string()
		.refine(
			(value) => {
				const port = parseInt(value);

				const isPortNumber = !isNaN(port);
				const isValidPortRange = port > 0 && port < MAX_PORT_RANGE;

				return isPortNumber && isValidPortRange;
			},
			{
				message: "Port is Invalid.",
			}
		)
		.optional(),
	MONGODB_URI: z.string().optional(),
	JWT_SECRET: z.string().optional(),
	JWT_REFRESH_SECRET: z.string().optional(),
	FRONTEND_URL: z
		.string()
		.refine((val) => {
			try {
				new URL(val);
				return true;
			} catch {
				return false;
			}
		}, "Invalid URL format")
		.optional(),
	ADMIN_URL: z
		.string()
		.refine((val) => {
			try {
				new URL(val);
				return true;
			} catch {
				return false;
			}
		}, "Invalid URL format")
		.optional(),
	CORS_EXTRA_ORIGINS: z.string().optional(),
	PAYSTACK_SECRET_KEY: z.string().optional(),
	PAYSTACK_BASE_URL: z.string().optional(),
	// Image storage (Cloudinary). Required in production; without them, uploads fail with 503 elsewhere.
	CLOUDINARY_CLOUD_NAME: optionalText,
	CLOUDINARY_API_KEY: optionalText,
	CLOUDINARY_API_SECRET: optionalText,
	// Key for hashing one-time codes (password reset, phone verification). Long random value.
	CODE_HASH_SECRET: optionalText,
	// SMS (Termii) for phone verification. Required in production; in development the code is printed instead.
	TERMII_API_KEY: optionalText,
	TERMII_SENDER_ID: optionalText,
	TERMII_BASE_URL: optionalText.refine((val) => {
		if (!val) return true;
		try {
			return new URL(val).protocol === "https:";
		} catch {
			return false;
		}
	}, "TERMII_BASE_URL must be an https URL"),
	// Store-wide cap on verification texts per day (protects the Termii balance).
	SMS_DAILY_LIMIT: optionalText.refine((val) => !val || /^[0-9]+$/.test(val), "SMS_DAILY_LIMIT must be a whole number"),
}).superRefine((env, ctx) => {
	if (env.NODE_ENV !== "production") return;
	for (const key of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET", "CODE_HASH_SECRET", "TERMII_API_KEY", "TERMII_SENDER_ID"] as const) {
		if (!env[key]) {
			ctx.addIssue({ code: "custom", path: [key], message: `${key} is required in production` });
		}
	}
});

type Env = z.infer<typeof envSchema>;

export const ENV: Env = envSchema.parse(process.env);
