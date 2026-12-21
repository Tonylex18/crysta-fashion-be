import "dotenv/config";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { base32Decode, base32Encode, totpCode, totpStep } from "../../utils/totp";
import { openSecret, sealSecret } from "../../utils/secret-box";
import { revokeSessions } from "../../utils/auth-session";
import { LOGIN_MAX_FAILURES } from "../../utils/login-guard";
import { RECOVERY_CODE_COUNT, resetTotp } from "./admin-2fa.service";
import { confirmPassword, expirePasswordCheck } from "../../test-utils/admin-session";

const stamp = Date.now();
const PASSWORD = "Twofa-password-123!";
const ORIGIN = "http://localhost:5174";
const userIds: string[] = [];

const createUser = async (label: string, role: "ADMIN" | "USER" = "ADMIN") => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `twofa-${label}-${stamp}@example.com`, name: "2FA", password: hash, passwordHash: hash, isEmailVerified: true, role },
	});
	userIds.push(user.id);
	return user;
};

afterAll(async () => {
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

const post = (path: string, body: object) => request(app).post(path).set("Origin", ORIGIN).send(body);
const login = (email: string) => post("/api/admin/admin-login", { email, password: PASSWORD });
const codeAt = (secret: string, stepOffset = 0) => totpCode(base32Decode(secret), totpStep() + stepOffset);

/** Password, set-up and confirmation: the first sign-in of a new admin. */
const enrol = async (email: string) => {
	const challengeToken = (await login(email)).body.challengeToken;
	const { secret } = (await post("/api/admin/auth/2fa/setup", { challengeToken })).body;
	const enabled = await post("/api/admin/auth/2fa/enable", { challengeToken, code: codeAt(secret) });
	return { secret, enabled };
};

describe("TOTP (RFC 6238 test values, SHA-1, 8 digits)", () => {
	const secret = Buffer.from("12345678901234567890");
	it.each([
		[59, "94287082"],
		[1111111109, "07081804"],
		[1111111111, "14050471"],
		[1234567890, "89005924"],
		[2000000000, "69279037"],
		[20000000000, "65353130"],
	])("time %i gives %s", (seconds, expected) => {
		expect(totpCode(secret, Math.floor(seconds / 30), 8)).toBe(expected);
	});

	it("base32 round-trips", () => {
		expect(base32Encode(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
		expect(base32Decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").equals(secret)).toBe(true);
	});
});

describe("sealed secrets", () => {
	it("round-trip, and refuse a tampered value", () => {
		const sealed = sealSecret("JBSWY3DPEHPK3PXP");
		expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
		expect(openSecret(sealed)).toBe("JBSWY3DPEHPK3PXP");
		const parts = sealed.split(".");
		parts[3] = Buffer.from("tampered").toString("base64url");
		expect(() => openSecret(parts.join("."))).toThrow();
	});
});

describe("first sign-in: setting up two-step sign-in", () => {
	it("the password alone gives no session, only a set-up challenge", async () => {
		const admin = await createUser("setup");
		const res = await login(admin.email);
		expect(res.status).toBe(200);
		expect(res.body.twoFactor).toBe("setup");
		expect(typeof res.body.challengeToken).toBe("string");
		expect(res.body.accessToken).toBeUndefined();
		expect(res.headers["set-cookie"]).toBeUndefined();
		// The challenge is not an access token.
		expect((await request(app).get("/api/admin/profile").set("Authorization", `Bearer ${res.body.challengeToken}`)).status).toBe(401);
	});

	it("confirms with a code, stores the secret encrypted and only hashes of the recovery codes", async () => {
		const admin = await createUser("enable");
		const challengeToken = (await login(admin.email)).body.challengeToken;
		const setup = await post("/api/admin/auth/2fa/setup", { challengeToken });
		expect(setup.status).toBe(200);
		expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/enewa_collection%3A/);
		expect(setup.body.otpauthUri).toContain(`secret=${setup.body.secret}`);

		expect((await post("/api/admin/auth/2fa/enable", { challengeToken, code: "000000" })).status).toBe(401);
		const enabled = await post("/api/admin/auth/2fa/enable", { challengeToken, code: codeAt(setup.body.secret) });
		expect(enabled.status).toBe(200);
		expect(typeof enabled.body.accessToken).toBe("string");
		expect(new Date(enabled.body.reauthUntil).getTime()).toBeGreaterThan(Date.now()); // sign-in confirms the password
		expect(enabled.body.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
		expect(enabled.body.user.totpSecret).toBeUndefined();

		const stored = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
		expect(stored.totpEnabledAt).not.toBeNull();
		expect(stored.totpPendingSecret).toBeNull();
		expect(stored.totpSecret).not.toContain(setup.body.secret);
		expect(openSecret(stored.totpSecret!)).toBe(setup.body.secret);
		const hashes = (await prisma.adminRecoveryCode.findMany({ where: { userId: admin.id } })).map((row) => row.codeHash);
		expect(hashes).toHaveLength(RECOVERY_CODE_COUNT);
		for (const plain of enabled.body.recoveryCodes) expect(hashes).not.toContain(plain);

		// Once on, the set-up steps can't be used again (they'd replace the secret).
		expect((await post("/api/admin/auth/2fa/setup", { challengeToken })).status).toBe(401);
	});

	it("a customer's password never gets a challenge", async () => {
		const customer = await createUser("customer", "USER");
		const res = await login(customer.email);
		expect(res.status).toBe(401);
		expect(res.body.challengeToken).toBeUndefined();
	});
});

describe("later sign-ins", () => {
	it("need a code; the same code can't be used twice", async () => {
		const admin = await createUser("verify");
		const { secret } = await enrol(admin.email);

		const first = await login(admin.email);
		expect(first.body.twoFactor).toBe("required");
		expect(first.body.accessToken).toBeUndefined();
		// Set-up used the current step, so the next code is the following one (inside the drift window).
		const code = codeAt(secret, 1);
		const ok = await post("/api/admin/auth/2fa/verify", { challengeToken: first.body.challengeToken, code });
		expect(ok.status).toBe(200);
		expect(typeof ok.body.accessToken).toBe("string");
		expect(ok.body.user.totpSecret).toBeUndefined();

		const second = await login(admin.email);
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: second.body.challengeToken, code })).status).toBe(401);
		// An older code is refused too.
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: second.body.challengeToken, code: codeAt(secret, -1) })).status).toBe(401);
	});

	it("a recovery code works once, in any case and with or without the dash", async () => {
		const admin = await createUser("recovery");
		const { enabled } = await enrol(admin.email);
		const [code] = enabled.body.recoveryCodes as string[];

		const first = await login(admin.email);
		const ok = await post("/api/admin/auth/2fa/verify", { challengeToken: first.body.challengeToken, recoveryCode: ` ${code.toUpperCase().replace("-", "")} ` });
		expect(ok.status).toBe(200);
		expect(ok.body.recoveryCodesLeft).toBe(RECOVERY_CODE_COUNT - 1);

		const again = await login(admin.email);
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: again.body.challengeToken, recoveryCode: code })).status).toBe(401);
	});

	it("a set-up challenge can't be used to verify, and nonsense or voided challenges are refused", async () => {
		const fresh = await createUser("mixup");
		const setupToken = (await login(fresh.email)).body.challengeToken;
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: setupToken, code: "123456" })).status).toBe(401);
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: "nonsense", code: "123456" })).status).toBe(401);

		const admin = await createUser("voided");
		const { secret } = await enrol(admin.email);
		const challenge = (await login(admin.email)).body.challengeToken;
		await revokeSessions(admin.id); // e.g. the password was changed meanwhile
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken: challenge, code: codeAt(secret, 1) })).status).toBe(401);
	});

	it(`wrong codes count toward the lockout: after ${LOGIN_MAX_FAILURES}, even the right code is refused`, async () => {
		const admin = await createUser("lockout");
		const { secret } = await enrol(admin.email);
		const challengeToken = (await login(admin.email)).body.challengeToken;
		for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
			expect((await post("/api/admin/auth/2fa/verify", { challengeToken, code: "000000" })).status).toBe(401);
		}
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken, code: codeAt(secret, 1) })).status).toBe(429);
		expect((await login(admin.email)).status).toBe(429);
	});
});

describe("signed in: status and new recovery codes", () => {
	it("new codes need the password re-check and a current code; the old ones stop working", async () => {
		const admin = await createUser("regenerate");
		const { secret, enabled } = await enrol(admin.email);
		const auth = `Bearer ${enabled.body.accessToken}`;

		const status = await request(app).get("/api/admin/2fa").set("Authorization", auth);
		expect(status.body.data).toMatchObject({ enabled: true, recoveryCodesLeft: RECOVERY_CODE_COUNT });

		const regenerate = (body: object) => request(app).post("/api/admin/2fa/recovery-codes").set("Authorization", auth).send(body);
		await expirePasswordCheck(enabled.body.accessToken);
		expect((await regenerate({ code: codeAt(secret, 1) })).status).toBe(403); // password check too old
		expect((await confirmPassword(app, enabled.body.accessToken, PASSWORD)).status).toBe(200);
		expect((await regenerate({ code: "000000" })).status).toBe(401);
		const fresh = await regenerate({ code: codeAt(secret, 1) });
		expect(fresh.status).toBe(200);
		expect(fresh.body.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);

		const challengeToken = (await login(admin.email)).body.challengeToken;
		const oldCode = enabled.body.recoveryCodes[0];
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken, recoveryCode: oldCode })).status).toBe(401);
		expect((await post("/api/admin/auth/2fa/verify", { challengeToken, recoveryCode: fresh.body.recoveryCodes[0] })).status).toBe(200);
	});
});

describe("server-side reset (npm run reset-admin-2fa)", () => {
	it("removes the secret and codes, signs the admin out everywhere, and asks for set-up again", async () => {
		const admin = await createUser("reset");
		await enrol(admin.email);
		await resetTotp(admin.id);
		const stored = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
		expect([stored.totpSecret, stored.totpEnabledAt, stored.totpLastStep]).toEqual([null, null, null]);
		expect(await prisma.adminRecoveryCode.count({ where: { userId: admin.id } })).toBe(0);
		expect(await prisma.refreshToken.count({ where: { userId: admin.id, revokedAt: null } })).toBe(0);
		expect((await login(admin.email)).body.twoFactor).toBe("setup");
	});
});
