import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const MAX_PORT_RANGE = 65536;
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
});

type Env = z.infer<typeof envSchema>;

export const ENV: Env = envSchema.parse(process.env);
