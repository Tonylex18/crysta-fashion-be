import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";

import { app } from "../../app";
import { adminSignIn } from "../../test-utils/admin-session";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { REAUTH_TTL_SECONDS } from "../../shared/middleware/require-reauth";

const stamp = Date.now();
const PASSWORD = "Grant-password-123!";
const ORIGIN = "http://localhost:5174";
const adminEmail = `grant-admin-${stamp}@example.com`;
const customerEmail = `grant-customer-${stamp}@example.com`;
const userIds: string[] = [];

beforeAll(async () => {
	const hash = hashPassword(PASSWORD);
	for (const [email, role] of [[adminEmail, "ADMIN"], [customerEmail, "USER"]] as const) {
		const user = await prisma.user.create({
			data: { email, name: "Grant Test", password: hash, passwordHash: hash, isEmailVerified: true, role },
		});
		userIds.push(user.id);
	}
});

afterAll(async () => {
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

const adminLogin = () => adminSignIn(app, adminEmail, PASSWORD);

// A route that needs a re-auth grant (customer data).
const customers = (accessToken: string, grant?: string) => {
	const req = request(app).get("/api/user/get-all-users").set("Authorization", `Bearer ${accessToken}`);
	return grant ? req.set("X-Reauth-Token", grant) : req;
};

const refreshCookie = (res: request.Response) => {
	const cookies = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
	return cookies.find((c) => c.startsWith("crysta_admin_rt="))!.split(";")[0];
};

describe("re-auth grant from admin login", () => {
	it("is returned at login, lasts 5 minutes, and opens re-auth routes without a second password", async () => {
		const login = await adminLogin();
		expect(login.status).toBe(200);
		expect(typeof login.body.reauthToken).toBe("string");
		expect(login.body.reauthExpiresIn).toBe(REAUTH_TTL_SECONDS);

		const payload = jwt.decode(login.body.reauthToken) as jwt.JwtPayload;
		expect(payload.exp! - payload.iat!).toBe(REAUTH_TTL_SECONDS);

		expect((await customers(login.body.accessToken)).status).toBe(403);
		expect((await customers(login.body.accessToken, login.body.reauthToken)).status).toBe(200);
	});

	it("is bound to its own session: another session's access token can't use it", async () => {
		const first = await adminLogin();
		const second = await adminLogin();
		const res = await customers(second.body.accessToken, first.body.reauthToken);
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("REAUTH_REQUIRED");
	});

	it("can't be obtained with a refresh cookie: refresh returns an access token only", async () => {
		const login = await adminLogin();
		const refreshed = await request(app)
			.post("/api/admin/auth/refresh")
			.set("Origin", ORIGIN)
			.set("Cookie", refreshCookie(login));
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.accessToken).toBeTruthy();
		expect(refreshed.body.reauthToken).toBeUndefined();
		expect(JSON.stringify(refreshed.body)).not.toMatch(/reauth/i);

		// Someone holding only the cookie gets a working access token, but no customer data.
		const res = await customers(refreshed.body.accessToken);
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("REAUTH_REQUIRED");
	});

	it("still needs the password once the grant has expired", async () => {
		const login = await adminLogin();
		const payload = jwt.decode(login.body.reauthToken) as jwt.JwtPayload;
		const expired = jwt.sign(
			{ typ: "reauth", sid: payload.sid, sub: payload.sub, aud: payload.aud, exp: Math.floor(Date.now() / 1000) - 1 },
			process.env.JWT_SECRET!,
		);
		expect((await customers(login.body.accessToken, expired)).status).toBe(403);
	});

	it("is not given to customers at login", async () => {
		const login = await request(app).post("/api/user/login").send({ email: customerEmail, password: PASSWORD });
		expect(login.status).toBe(200);
		expect(login.body.reauthToken).toBeUndefined();
		expect(login.body.sessionId).toBeUndefined();
	});
});
