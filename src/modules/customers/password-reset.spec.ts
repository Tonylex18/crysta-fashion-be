import "dotenv/config";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Emails are captured instead of sent.
const sent: Array<{ to: string; subject: string; text: string }> = [];
vi.mock("../../utils/sendMail/nodeMailer", () => ({
	default: vi.fn(async (to: string, subject: string, text: string) => {
		sent.push({ to, subject, text });
	}),
}));

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { MAX_CODE_ATTEMPTS } from "../../utils/verification-code";

const stamp = Date.now();
const PASSWORD = "Old-password-123!";
const NEW_PASSWORD = "New-password-456!";
const customerEmail = `reset-customer-${stamp}@example.com`;
const adminEmail = `reset-admin-${stamp}@example.com`;
const userIds: string[] = [];

const createUser = async (email: string, role: "USER" | "ADMIN") => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email, name: "Reset Test", password: hash, passwordHash: hash, isEmailVerified: true, role },
	});
	userIds.push(user.id);
	return user;
};

const codeFrom = (to: string) => {
	const mail = [...sent].reverse().find((m) => m.to === to && /reset code/i.test(m.subject));
	return mail?.text.match(/\b(\d{6})\b/)?.[1];
};

const login = (email: string, password: string) => request(app).post("/api/user/login").send({ email, password });

const GENERIC_ACCEPTED = "If an account exists for that email, we've sent a password reset code to it.";

beforeAll(async () => {
	await createUser(customerEmail, "USER");
	await createUser(adminEmail, "ADMIN");
});

afterEach(() => {
	sent.length = 0;
	vi.unstubAllGlobals();
});

afterAll(async () => {
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

describe("Turnstile on storefront auth routes", () => {
	// Outside NODE_ENV=test the real middleware runs; Cloudflare's siteverify is stubbed.
	const withCaptcha = async (success: boolean, fn: () => Promise<void>) => {
		const env = { NODE_ENV: process.env.NODE_ENV, TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY };
		process.env.NODE_ENV = "development";
		process.env.TURNSTILE_SECRET_KEY = "test-secret";
		const realFetch = globalThis.fetch;
		vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
			String(url).includes("challenges.cloudflare.com")
				? new Response(JSON.stringify({ success }), { status: 200 })
				: realFetch(url, init),
		));
		try {
			await fn();
		} finally {
			process.env.NODE_ENV = env.NODE_ENV;
			if (env.TURNSTILE_SECRET_KEY === undefined) delete process.env.TURNSTILE_SECRET_KEY;
			else process.env.TURNSTILE_SECRET_KEY = env.TURNSTILE_SECRET_KEY;
		}
	};

	it.each([
		["/api/user/login", { email: customerEmail, password: PASSWORD }],
		["/api/user/sign-up", { name: "X", email: `captcha-${stamp}@example.com`, password: PASSWORD }],
		["/api/user/forgot-password", { email: customerEmail }],
		["/api/user/request-new-otp", { email: customerEmail }],
	])("%s rejects a missing captcha token", async (path, body) => {
		await withCaptcha(true, async () => {
			const res = await request(app).post(path).send(body);
			expect(res.status).toBe(400);
			expect(res.body.code).toBe("CAPTCHA_REQUIRED");
		});
	});

	it("login rejects a token Cloudflare says is invalid", async () => {
		await withCaptcha(false, async () => {
			const res = await request(app).post("/api/user/login").send({ email: customerEmail, password: PASSWORD, turnstileToken: "bad" });
			expect(res.status).toBe(400);
			expect(res.body.code).toBe("CAPTCHA_REQUIRED");
		});
	});

	it("login proceeds with a valid token", async () => {
		await withCaptcha(true, async () => {
			const res = await request(app).post("/api/user/login").send({ email: customerEmail, password: PASSWORD, turnstileToken: "ok" });
			expect(res.status).toBe(200);
			expect(res.body.accessToken).toBeTruthy();
		});
	});
});

describe("forgot password", () => {
	it("answers the same whether or not the account exists, and only emails real customers", async () => {
		const unknown = await request(app).post("/api/user/forgot-password").send({ email: `nobody-${stamp}@example.com` });
		const admin = await request(app).post("/api/user/forgot-password").send({ email: adminEmail });
		const known = await request(app).post("/api/user/forgot-password").send({ email: customerEmail.toUpperCase() });
		for (const res of [unknown, admin, known]) {
			expect(res.status).toBe(200);
			expect(res.body).toEqual({ success: true, message: GENERIC_ACCEPTED });
		}
		await vi.waitFor(() => expect(sent.length).toBe(1));
		expect(sent[0].to).toBe(customerEmail);
		expect(codeFrom(customerEmail)).toMatch(/^\d{6}$/);
	});

	it("rejects an invalid email address", async () => {
		const res = await request(app).post("/api/user/forgot-password").send({ email: "not-an-email" });
		expect(res.status).toBe(400);
	});

	it("stores only a hash of the code", async () => {
		await request(app).post("/api/user/forgot-password").send({ email: customerEmail });
		await vi.waitFor(() => expect(codeFrom(customerEmail)).toBeTruthy());
		const code = codeFrom(customerEmail)!;
		const row = await prisma.verificationCode.findFirst({ where: { userId: userIds[0], purpose: "PASSWORD_RESET" } });
		expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.codeHash).not.toContain(code);
	});

	it("burns the code after too many wrong guesses", async () => {
		await request(app).post("/api/user/forgot-password").send({ email: customerEmail });
		await vi.waitFor(() => expect(codeFrom(customerEmail)).toBeTruthy());
		const code = codeFrom(customerEmail)!;
		const wrong = code === "000000" ? "111111" : "000000";
		for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) {
			const res = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code: wrong, newPassword: NEW_PASSWORD });
			expect(res.status).toBe(400);
			expect(res.body.message).toMatch(/Invalid or expired code/);
		}
		const late = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code, newPassword: NEW_PASSWORD });
		expect(late.status).toBe(400);
		expect((await login(customerEmail, PASSWORD)).status).toBe(200);
	});

	it("rejects an expired code", async () => {
		await request(app).post("/api/user/forgot-password").send({ email: customerEmail });
		await vi.waitFor(() => expect(codeFrom(customerEmail)).toBeTruthy());
		await prisma.verificationCode.updateMany({ where: { userId: userIds[0] }, data: { expiresAt: new Date(Date.now() - 1000) } });
		const res = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code: codeFrom(customerEmail), newPassword: NEW_PASSWORD });
		expect(res.status).toBe(400);
	});

	it("rejects a too-short password without using up the code", async () => {
		await request(app).post("/api/user/forgot-password").send({ email: customerEmail });
		await vi.waitFor(() => expect(codeFrom(customerEmail)).toBeTruthy());
		const res = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code: codeFrom(customerEmail), newPassword: "short" });
		expect(res.status).toBe(400);
		const row = await prisma.verificationCode.findFirst({ where: { userId: userIds[0], purpose: "PASSWORD_RESET" } });
		expect(row?.attempts).toBe(0);
	});

	it("resets the password with the right code, signs out other sessions, and can't be reused", async () => {
		const before = await login(customerEmail, PASSWORD);
		expect(before.status).toBe(200);
		const oldCookie = before.headers["set-cookie"];

		await request(app).post("/api/user/forgot-password").send({ email: customerEmail });
		await vi.waitFor(() => expect(codeFrom(customerEmail)).toBeTruthy());
		const code = codeFrom(customerEmail)!;

		const res = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code, newPassword: NEW_PASSWORD });
		expect(res.status).toBe(200);
		expect(JSON.stringify(res.body)).not.toMatch(/password"|hash|token/i);

		expect((await login(customerEmail, PASSWORD)).status).toBe(401);
		expect((await login(customerEmail, NEW_PASSWORD)).status).toBe(200);

		const refresh = await request(app).post("/api/user/auth/refresh").set("Origin", process.env.FRONTEND_URL || "http://localhost:5173").set("Cookie", oldCookie);
		expect(refresh.status).toBe(401);

		const reuse = await request(app).post("/api/user/reset-password").send({ email: customerEmail, code, newPassword: "Another-pass-789!" });
		expect(reuse.status).toBe(400);
		await vi.waitFor(() => expect(sent.some((m) => /password was changed/i.test(m.subject))).toBe(true));
	});

	it("never resets an admin account", async () => {
		const res = await request(app).post("/api/user/reset-password").send({ email: adminEmail, code: "123456", newPassword: NEW_PASSWORD });
		expect(res.status).toBe(400);
		expect(await prisma.verificationCode.count({ where: { userId: userIds[1] } })).toBe(0);
	});
});
