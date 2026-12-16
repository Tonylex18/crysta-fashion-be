import { NextFunction, Request, Response } from "express";
import { getAllowedOrigins } from "../../bootstrap/cors";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 8000;
const MAX_TOKEN_LENGTH = 2048;

export const CAPTCHA_REQUIRED_CODE = "CAPTCHA_REQUIRED";

/** Actions the frontends pass to the widget. In production the token's action must match the route. */
export type TurnstileAction = "contact" | "newsletter" | "signup" | "otp_resend" | "login" | "password_reset";

type SiteverifyResult = {
	success: boolean;
	"error-codes"?: string[];
	action?: string;
	hostname?: string;
};

const isProduction = () => process.env.NODE_ENV === "production";
let warnedMissingSecret = false;

const captchaFailed = (res: Response, message = "Please complete the verification check and try again.") =>
	res.status(400).json({ success: false, code: CAPTCHA_REQUIRED_CODE, message });

const allowedHostnames = () =>
	new Set(
		getAllowedOrigins().map((origin) => {
			try {
				return new URL(origin).hostname;
			} catch {
				return "";
			}
		}),
	);

/**
 * Requires a valid Cloudflare Turnstile token in req.body.turnstileToken. Fails closed: if Cloudflare
 * can't be reached, or production has no TURNSTILE_SECRET_KEY, the request is refused.
 * Outside production with no secret set, the check is skipped (with a warning) so local dev keeps working.
 */
export const requireTurnstile = (action: TurnstileAction) => async (req: Request, res: Response, next: NextFunction) => {
	if (process.env.NODE_ENV === "test") {
		return next();
	}

	const secret = process.env.TURNSTILE_SECRET_KEY;
	if (!secret) {
		if (isProduction()) {
			console.error("TURNSTILE_SECRET_KEY is not set: refusing captcha-protected requests.");
			return res.status(503).json({ success: false, message: "Verification is unavailable right now. Please try again later." });
		}
		if (!warnedMissingSecret) {
			warnedMissingSecret = true;
			console.warn("TURNSTILE_SECRET_KEY is not set: skipping captcha checks (development only).");
		}
		return next();
	}

	const token = typeof req.body?.turnstileToken === "string" ? req.body.turnstileToken : "";
	if (!token || token.length > MAX_TOKEN_LENGTH) {
		return captchaFailed(res);
	}

	let result: SiteverifyResult;
	try {
		const body = new URLSearchParams({ secret, response: token });
		if (req.ip) body.set("remoteip", req.ip);
		const response = await fetch(SITEVERIFY_URL, {
			method: "POST",
			body,
			signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
		});
		if (!response.ok) {
			throw new Error(`siteverify HTTP ${response.status}`);
		}
		result = (await response.json()) as SiteverifyResult;
	} catch (error: any) {
		console.error("Turnstile verification failed:", error?.message);
		return res.status(503).json({ success: false, message: "Verification is unavailable right now. Please try again later." });
	}

	if (!result.success) {
		const expired = result["error-codes"]?.includes("timeout-or-duplicate");
		return captchaFailed(res, expired ? "The verification check expired. Please try again." : undefined);
	}

	// Cloudflare's test keys return a fixed action and hostname, so these checks only run in production.
	if (isProduction()) {
		if (result.action !== action) {
			return captchaFailed(res);
		}
		if (!result.hostname || !allowedHostnames().has(result.hostname)) {
			return captchaFailed(res);
		}
	}

	return next();
};
