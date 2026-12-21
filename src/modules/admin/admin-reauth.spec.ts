import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../app";
import { adminSignIn, confirmPassword, expirePasswordCheck, sessionOf } from "../../test-utils/admin-session";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { REAUTH_TTL_SECONDS } from "../../shared/middleware/require-reauth";

// The admin password re-check lasts 5 minutes from the last confirmation, kept on the session
// in the database: it survives a reload (a refreshed access token for the same session), but
// the client can't extend it and another session doesn't inherit it.

const stamp = Date.now();
const PASSWORD = "Reauth-password-123!";
const ORIGIN = "http://localhost:5174";
const adminEmail = `reauth-admin-${stamp}@example.com`;
const customerEmail = `reauth-customer-${stamp}@example.com`;
const userIds: string[] = [];
const WINDOW_MS = REAUTH_TTL_SECONDS * 1000;

beforeAll(async () => {
	const hash = hashPassword(PASSWORD);
	for (const [email, role] of [[adminEmail, "ADMIN"], [customerEmail, "USER"]] as const) {
		const user = await prisma.user.create({
			data: { email, name: "Reauth Test", password: hash, passwordHash: hash, isEmailVerified: true, role },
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

// A route that needs a recent password check (customer data).
const customers = (accessToken: string) => request(app).get("/api/user/get-all-users").set("Authorization", `Bearer ${accessToken}`);
const profile = (accessToken: string) => request(app).get("/api/admin/profile").set("Authorization", `Bearer ${accessToken}`);

const refreshCookie = (res: request.Response) => {
	const cookies = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
	return cookies.find((c) => c.startsWith("crysta_admin_rt="))!.split(";")[0];
};

/** What a page reload does: a new access token for the same session, from the refresh cookie. */
const reload = async (signedIn: request.Response) => {
	const refreshed = await request(app).post("/api/admin/auth/refresh").set("Origin", ORIGIN).set("Cookie", refreshCookie(signedIn));
	expect(refreshed.status).toBe(200);
	return refreshed;
};

/** Sets this session's last confirmation to `msAgo` before now. */
const confirmedAgo = (accessToken: string, msAgo: number) => {
	const { userId, sessionId } = sessionOf(accessToken);
	return prisma.refreshToken.updateMany({ where: { userId, familyId: sessionId }, data: { passwordConfirmedAt: new Date(Date.now() - msAgo) } });
};

const untilOf = (res: request.Response) => (res.body.reauthUntil ? new Date(res.body.reauthUntil).getTime() : null);

describe("admin password re-check (5 minutes, kept on the session)", () => {
	it("counts sign-in with password and two-step code as a confirmation", async () => {
		const before = Date.now();
		const login = await adminLogin();
		expect(login.status).toBe(200);
		expect(login.body.reauthToken).toBeUndefined();
		const until = untilOf(login)!;
		expect(until).toBeGreaterThanOrEqual(before + WINDOW_MS - 1000);
		expect(until).toBeLessThanOrEqual(Date.now() + WINDOW_MS);

		expect((await customers(login.body.accessToken)).status).toBe(200);
		expect(untilOf(await profile(login.body.accessToken))).toBe(until);
	});

	it("survives a reload inside the window: no new password prompt, same end time", async () => {
		const login = await adminLogin();
		await confirmedAgo(login.body.accessToken, 60_000); // confirmed a minute ago
		const until = untilOf(await profile(login.body.accessToken))!;

		const refreshed = await reload(login);
		expect(refreshed.body.reauthUntil).toBeUndefined(); // refresh itself never confirms anything
		expect(untilOf(await profile(refreshed.body.accessToken))).toBe(until);
		expect((await customers(refreshed.body.accessToken)).status).toBe(200);

		// A second reload (rotation of the rotated token) keeps it too.
		const again = await reload(refreshed);
		expect((await customers(again.body.accessToken)).status).toBe(200);
		expect(untilOf(await profile(again.body.accessToken))).toBe(until);
	});

	it("asks for the password after the window, reload or not, and the password opens it again", async () => {
		const login = await adminLogin();
		await expirePasswordCheck(login.body.accessToken);

		const refreshed = await reload(login);
		for (const token of [login.body.accessToken, refreshed.body.accessToken]) {
			const res = await customers(token);
			expect(res.status).toBe(403);
			expect(res.body.code).toBe("REAUTH_REQUIRED");
			expect((await profile(token)).body.reauthUntil).toBeNull();
		}

		expect((await confirmPassword(app, refreshed.body.accessToken, "Wrong-password-1!")).status).toBe(401);
		expect((await customers(refreshed.body.accessToken)).status).toBe(403);

		const confirmed = await confirmPassword(app, refreshed.body.accessToken, PASSWORD);
		expect(confirmed.status).toBe(200);
		expect(untilOf(confirmed)).toBeGreaterThan(Date.now() + WINDOW_MS - 5000);
		// The whole session is confirmed: the token from before the reload too.
		expect((await customers(login.body.accessToken)).status).toBe(200);
		expect((await customers(refreshed.body.accessToken)).status).toBe(200);
	});

	it("ends exactly 5 minutes after the confirmation, measured on the server", async () => {
		const login = await adminLogin();
		await confirmedAgo(login.body.accessToken, WINDOW_MS - 2000);
		expect((await customers(login.body.accessToken)).status).toBe(200);
		await confirmedAgo(login.body.accessToken, WINDOW_MS + 1000);
		expect((await customers(login.body.accessToken)).status).toBe(403);
	});

	it("can't be extended by the client: reloads, profile reads and sensitive requests don't move it", async () => {
		const login = await adminLogin();
		await confirmedAgo(login.body.accessToken, 4 * 60_000);
		const until = untilOf(await profile(login.body.accessToken))!;

		const refreshed = await reload(login);
		await customers(refreshed.body.accessToken);
		// Old-style or made-up headers and fields are ignored.
		await request(app)
			.get("/api/user/get-all-users")
			.set("Authorization", `Bearer ${refreshed.body.accessToken}`)
			.set("X-Reauth-Token", "anything")
			.query({ reauthUntil: new Date(Date.now() + 3_600_000).toISOString() });
		expect(untilOf(await profile(refreshed.body.accessToken))).toBe(until);

		// Once the five minutes are up, none of that helped.
		await confirmedAgo(login.body.accessToken, WINDOW_MS + 1000);
		expect((await customers(refreshed.body.accessToken)).status).toBe(403);
	});

	it("isn't inherited by another session of the same admin", async () => {
		const first = await adminLogin();
		const second = await adminLogin();
		await expirePasswordCheck(second.body.accessToken);
		expect(sessionOf(first.body.accessToken).sessionId).not.toBe(sessionOf(second.body.accessToken).sessionId);

		expect((await customers(first.body.accessToken)).status).toBe(200);
		const res = await customers(second.body.accessToken);
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("REAUTH_REQUIRED");
		expect((await profile(second.body.accessToken)).body.reauthUntil).toBeNull();

		// Confirming in the second session doesn't touch the first one's time.
		await confirmedAgo(first.body.accessToken, 60_000);
		const firstUntil = untilOf(await profile(first.body.accessToken));
		expect((await confirmPassword(app, second.body.accessToken, PASSWORD)).status).toBe(200);
		expect(untilOf(await profile(first.body.accessToken))).toBe(firstUntil);
	});

	it("ends when the session is signed out", async () => {
		const login = await adminLogin();
		expect((await customers(login.body.accessToken)).status).toBe(200);
		const out = await request(app).post("/api/admin/auth/signout").set("Origin", ORIGIN).set("Cookie", refreshCookie(login));
		expect(out.status).toBe(200);
		// The access token lives a few more minutes, but the session's confirmation is gone.
		expect((await customers(login.body.accessToken)).status).toBe(403);
		expect((await confirmPassword(app, login.body.accessToken, PASSWORD)).status).toBe(401);
	});

	it("is not given to customers at login", async () => {
		const login = await request(app).post("/api/user/login").send({ email: customerEmail, password: PASSWORD });
		expect(login.status).toBe(200);
		expect(login.body.reauthUntil).toBeUndefined();
		expect(login.body.sessionId).toBeUndefined();
	});
});
