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
	// Encrypts admin two-step sign-in secrets: 32 random bytes, base64 (openssl rand -base64 32).
	// Back it up: without it every admin has to set up two-step sign-in again.
	TOTP_ENCRYPTION_KEY: optionalText.refine((val) => !val || Buffer.from(val, "base64").length === 32, "TOTP_ENCRYPTION_KEY must be 32 bytes, base64"),
	// Phone verification by SMS. "true" turns it on; anything else (or unset) leaves it off.
	PHONE_VERIFICATION_ENABLED: optionalText.refine((val) => !val || /^(true|false)$/i.test(val), "PHONE_VERIFICATION_ENABLED must be true or false"),
	// Home delivery to a street address. "true" turns it on; otherwise checkout is pickup-only.
	HOME_DELIVERY_ENABLED: optionalText.refine((val) => !val || /^(true|false)$/i.test(val), "HOME_DELIVERY_ENABLED must be true or false"),
	// SMS (Termii) for phone verification. Needed in production only when PHONE_VERIFICATION_ENABLED
	// is true; in development the code is printed instead.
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
	const smsOn = env.PHONE_VERIFICATION_ENABLED?.toLowerCase() === "true";
	const required = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET", "CODE_HASH_SECRET", "TOTP_ENCRYPTION_KEY", ...(smsOn ? (["TERMII_API_KEY", "TERMII_SENDER_ID"] as const) : [])] as const;
	for (const key of required) {
		if (!env[key]) {
			ctx.addIssue({ code: "custom", path: [key], message: `${key} is required in production` });
		}
	}
});

type Env = z.infer<typeof envSchema>;

export const ENV: Env = envSchema.parse(process.env);
