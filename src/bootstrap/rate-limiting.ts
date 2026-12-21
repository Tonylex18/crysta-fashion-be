import { Application, Request, RequestHandler, Response } from "express";
import { rateLimit, Options } from "express-rate-limit";
import { LOGIN_LOCK_MINUTES, LOGIN_MAX_FAILURES, loginLockedBody } from "../utils/login-guard";
import { PostgresRateLimitStore } from "../utils/rate-limit-store";
import { requireTurnstile, TurnstileAction } from "../shared/middleware/require-turnstile";

const MINUTE = 60 * 1000;
const isProduction = process.env.NODE_ENV === "production";
const isTest = process.env.NODE_ENV === "test";

/** Production limit, or a looser one in development. Never disabled outside tests. */
const limitFor = (production: number, development: number) => (isProduction ? production : development);

const baseOptions: Partial<Options> = {
	standardHeaders: "draft-8",
	legacyHeaders: false,
	skip: (req) => isTest || req.method === "OPTIONS",
};

const message = (text: string) => ({ success: false, message: text });

const emailKey = (req: Request) => (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "");

// Counters below live in Postgres (shared by all instances, kept across restarts). Only the
// coarse /api limiter stays in memory: it runs on every request and is a flood guard, not a security limit.
const sharedStore = (name: string) => new PostgresRateLimitStore(name);

// Everything under /api, per IP. In memory on purpose (see above).
const apiLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(3000, 10000),
	message: message("Too many requests, please try again later."),
});

// Password logins, signup and token refresh, per IP. Successful logins don't count.
const authLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(20, 200),
	skipSuccessfulRequests: true,
	store: sharedStore("auth-ip"),
	message: message("Too many authentication attempts, please try again later."),
});

// Password logins, per email, so guesses spread across many IPs are still capped. Failed attempts
// only. Same limits and answer as the account lockout, and it applies to addresses with no account
// too, so the 429 doesn't reveal whether an account exists. Shared by the customer and admin logins.
const loginEmailLimiter = rateLimit({
	...baseOptions,
	windowMs: LOGIN_LOCK_MINUTES * MINUTE,
	limit: LOGIN_MAX_FAILURES,
	skipSuccessfulRequests: true,
	keyGenerator: (req: Request) => `login-email:${emailKey(req)}`,
	store: sharedStore("login-email"),
	message: loginLockedBody,
});

// OTP verify/resend, per IP.
const otpIpLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(10, 100),
	store: sharedStore("otp-ip"),
	message: message("Too many verification attempts, please try again later."),
});

// OTP verify/resend, per target email, so guesses spread across many IPs are still capped.
const otpEmailLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(10, 100),
	keyGenerator: (req: Request) => `otp-email:${emailKey(req)}`,
	store: sharedStore("otp-email"),
	message: message("Too many verification attempts for this account, please try again later."),
});

// Public forms (contact, newsletter): POSTs only, per IP.
const publicFormLimiter = rateLimit({
	...baseOptions,
	windowMs: 60 * MINUTE,
	limit: limitFor(10, 100),
	skip: (req) => isTest || req.method !== "POST",
	store: sharedStore("public-form-ip"),
	message: message("Too many submissions, please try again later."),
});

// Signups, per IP. Counts every attempt: each successful signup sends an email.
const signupIpLimiter = rateLimit({
	...baseOptions,
	windowMs: 60 * MINUTE,
	limit: limitFor(5, 50),
	store: sharedStore("signup-ip"),
	message: message("Too many sign-up attempts, please try again later."),
});

// --- Public routes that send an email to an address the visitor types in (contact acknowledgement,
// newsletter welcome, signup code, OTP resend). These run after the captcha, so only requests that
// solved it are counted, and nobody can use up someone else's allowance without solving captchas.

const tooManyEmails = message("Too many emails have been sent to this address. Please try again later.");

// Per recipient, across all email-sending routes: one address can't be flooded from many IPs.
const recipientHourlyLimiter = rateLimit({
	...baseOptions,
	windowMs: 60 * MINUTE,
	limit: limitFor(6, 60),
	keyGenerator: (req: Request) => `recipient-hour:${emailKey(req)}`,
	store: sharedStore("recipient-hour"),
	message: tooManyEmails,
});

const recipientDailyLimiter = rateLimit({
	...baseOptions,
	windowMs: 24 * 60 * MINUTE,
	limit: limitFor(12, 120),
	keyGenerator: (req: Request) => `recipient-day:${emailKey(req)}`,
	store: sharedStore("recipient-day"),
	message: tooManyEmails,
});

// Store-wide daily cap on these emails, below the mail account's own sending limit, so a captcha
// farm can't get the Gmail account suspended. Order and payment emails don't count toward it.
const PUBLIC_EMAIL_DAILY_LIMIT = Number(process.env.PUBLIC_EMAIL_DAILY_LIMIT) || 400;
const publicEmailDailyCap = rateLimit({
	...baseOptions,
	windowMs: 24 * 60 * MINUTE,
	limit: limitFor(PUBLIC_EMAIL_DAILY_LIMIT, 10 * PUBLIC_EMAIL_DAILY_LIMIT),
	keyGenerator: () => "all",
	store: sharedStore("public-email-day"),
	handler: (_req, res, _next, options) => {
		console.error(`Public email daily cap (${options.limit}) reached: contact, newsletter, signup, OTP resend and password reset are paused.`);
		res.status(options.statusCode).json(message("We're receiving a lot of requests right now. Please try again later."));
	},
});

/** Captcha, then the per-recipient and store-wide email limits. Put it before the handler on each route. */
export const emailSendGuards = (action: TurnstileAction): RequestHandler[] => [
	requireTurnstile(action),
	recipientHourlyLimiter,
	recipientDailyLimiter,
	publicEmailDailyCap,
];

// --- Phone verification texts. Each SMS costs money, so the send route is limited per number, per IP
// and store-wide. These run after loadCustomerPhone, which puts the customer's own number in
// res.locals.phone, so the per-number limits key on the number that gets the text.
// RATE_LIMITS_IN_TESTS=1 turns them on under NODE_ENV=test so their own test can check them.
const smsLimitSkip = (req: Request) =>
	(isTest && process.env.RATE_LIMITS_IN_TESTS !== "1") || req.method === "OPTIONS";
const phoneKey = (prefix: string) => (_req: Request, res: Response) => `${prefix}:${String(res.locals.phone ?? "")}`;
const tooManyTexts = message("Too many codes have been requested. Please try again later.");

const phoneSendIpLimiter = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 60 * MINUTE,
	limit: limitFor(10, 100),
	store: sharedStore("phone-send-ip"),
	message: tooManyTexts,
});

const phoneSendHourlyLimiter = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 60 * MINUTE,
	limit: limitFor(3, 30),
	keyGenerator: phoneKey("phone-send-hour"),
	store: sharedStore("phone-send-hour"),
	message: tooManyTexts,
});

const phoneSendDailyLimiter = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 24 * 60 * MINUTE,
	limit: limitFor(6, 60),
	keyGenerator: phoneKey("phone-send-day"),
	store: sharedStore("phone-send-day"),
	message: tooManyTexts,
});

// Store-wide daily cap on verification texts, so many accounts together can't drain the balance.
const SMS_DAILY_LIMIT = Number(process.env.SMS_DAILY_LIMIT) || 300;
const smsDailyCap = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 24 * 60 * MINUTE,
	limit: limitFor(SMS_DAILY_LIMIT, 10 * SMS_DAILY_LIMIT),
	keyGenerator: () => "all",
	store: sharedStore("sms-day"),
	handler: (_req, res, _next, options) => {
		console.error(`SMS daily cap (${options.limit}) reached: phone verification texts are paused.`);
		res.status(options.statusCode).json(message("We can't send codes right now. Please try again later."));
	},
});

// Code checks. Each code also allows only 5 attempts before it's burnt.
const phoneVerifyIpLimiter = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 15 * MINUTE,
	limit: limitFor(10, 100),
	store: sharedStore("phone-verify-ip"),
	message: message("Too many verification attempts, please try again later."),
});

const phoneVerifyLimiter = rateLimit({
	...baseOptions,
	skip: smsLimitSkip,
	windowMs: 15 * MINUTE,
	limit: limitFor(10, 100),
	keyGenerator: phoneKey("phone-verify"),
	store: sharedStore("phone-verify"),
	message: message("Too many verification attempts for this number, please try again later."),
});

// Personalisation writes (record a view, search or category, merge), per signed-in shopper. A
// shopper browsing quickly records a view per product page, so this is generous.
export const activityLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(300, 3000),
	keyGenerator: (req: Request) => `activity:${req.user?.id ?? "anonymous"}`,
	store: sharedStore("activity-user"),
	message: message("Too many requests, please try again later."),
});

// Guests' activity events (store-wide totals only), per IP. The IP is used for the limit only and
// never stored with the totals.
export const activityEventLimiter = rateLimit({
	...baseOptions,
	windowMs: 15 * MINUTE,
	limit: limitFor(300, 3000),
	store: sharedStore("activity-ip"),
	message: message("Too many requests, please try again later."),
});

/** The sign-in limiter (per IP, failed attempts only), for other routes that check a password. */
export const passwordCheckLimiter = authLimiter;

/** For POST /api/user/phone/send-code, after loadCustomerPhone. */
export const phoneSendGuards: RequestHandler[] = [phoneSendIpLimiter, phoneSendHourlyLimiter, phoneSendDailyLimiter, smsDailyCap];
/** For POST /api/user/phone/verify, after loadCustomerPhone. */
export const phoneVerifyGuards: RequestHandler[] = [phoneVerifyIpLimiter, phoneVerifyLimiter];

const handleRateLimiting = (app: Application) => {
	app.use("/api", apiLimiter);

	for (const path of [
		"/api/user/login",
		"/api/user/sign-up",
		"/api/user/auth/refresh",
		"/api/admin/admin-login",
		"/api/admin/admin-signup",
		"/api/admin/auth/refresh",
		"/api/admin/auth/reauth",
		"/api/admin/auth/2fa",
		"/api/admin/2fa",
	]) {
		app.use(path, authLimiter);
	}

	for (const path of ["/api/user/login", "/api/admin/admin-login"]) {
		app.use(path, loginEmailLimiter);
	}

	for (const path of [
		"/api/user/verify-user-mail",
		"/api/user/request-new-otp",
		"/api/user/forgot-password",
		"/api/user/reset-password",
		"/api/admin/verify-admin-mail",
		"/api/admin/request-new-otp",
	]) {
		app.use(path, otpIpLimiter, otpEmailLimiter);
	}

	app.use("/api/user/sign-up", signupIpLimiter);

	app.use("/api/contact", publicFormLimiter);
	app.use("/api/newsletter", publicFormLimiter);
};

export default handleRateLimiting;
