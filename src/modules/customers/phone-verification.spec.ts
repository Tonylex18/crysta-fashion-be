import "dotenv/config";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Texts are captured instead of sent; failSms makes the next send fail.
const texts: Array<{ to: string; text: string }> = [];
let failSms = false;
const smsSends = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../utils/sms/termii", () => ({
	sendSms: vi.fn(async (to: string, text: string) => {
		smsSends.count++;
		if (failSms) throw new Error("Termii unavailable");
		texts.push({ to, text });
	}),
}));
vi.mock("../../utils/sendMail/nodeMailer", () => ({ default: vi.fn(async () => undefined) }));

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { MAX_CODE_ATTEMPTS } from "../../utils/verification-code";
import { normalizeNigerianPhone } from "../../utils/phone";

const stamp = Date.now();
const PASSWORD = "Phone-password-123!";
const userIds: string[] = [];
let seq = 0;

// A unique Nigerian mobile number per test user.
const newPhone = () => `+23480${String(stamp + seq++).slice(-8)}`;

const createCustomer = async (phone: string | null = newPhone()) => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `phone-${stamp}-${seq++}@example.com`, name: "Phone Test", password: hash, passwordHash: hash, isEmailVerified: true, phone },
	});
	userIds.push(user.id);
	const login = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
	expect(login.status).toBe(200);
	const as = (method: "get" | "post" | "put", path: string) =>
		request(app)[method](path).set("Authorization", `Bearer ${login.body.accessToken}`);
	return { user, as };
};

type Customer = Awaited<ReturnType<typeof createCustomer>>;
const profile = async (c: Customer) => (await c.as("get", "/api/user/profile")).body.user;
const sendCode = (c: Customer) => c.as("post", "/api/user/phone/send-code").send({});
const verify = (c: Customer, code: string) => c.as("post", "/api/user/phone/verify").send({ code });
const lastCodeTo = (phone: string) => [...texts].reverse().find((t) => t.to === phone)?.text.match(/\b(\d{6})\b/)?.[1];
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

// Phone verification is off by default (launch); these tests switch it on, except where noted.
beforeEach(() => {
	process.env.PHONE_VERIFICATION_ENABLED = "true";
});

afterEach(() => {
	delete process.env.PHONE_VERIFICATION_ENABLED;
	failSms = false;
	delete process.env.RATE_LIMITS_IN_TESTS;
});

afterAll(async () => {
	await prisma.verificationCode.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	// Counters from the rate-limit test (dev database).
	await prisma.$executeRaw`DELETE FROM "RateLimitCounter" WHERE "key" LIKE 'phone-%' OR "key" LIKE 'sms-day:%'`;
	await prisma.$disconnect();
});

describe("Nigerian phone format", () => {
	it("accepts the usual ways of writing a mobile number and stores +234", () => {
		for (const input of ["08031234567", "0803 123 4567", "8031234567", "2348031234567", "+234 803-123-4567", "+234(0)8031234567"]) {
			expect(normalizeNigerianPhone(input)).toBe("+2348031234567");
		}
		expect(normalizeNigerianPhone("07061234567")).toBe("+2347061234567");
		expect(normalizeNigerianPhone("09121234567")).toBe("+2349121234567");
	});

	it("rejects anything that isn't a Nigerian mobile number", () => {
		for (const input of ["", "0803123456", "080312345678", "06031234567", "+447911123456", "0803abc4567", "+1 803 123 4567", 8031234567, null]) {
			expect(normalizeNigerianPhone(input)).toBeNull();
		}
	});
});

describe("phone at signup", () => {
	const signUp = (phone?: string) =>
		request(app).post("/api/user/sign-up").send({ name: "Signup Phone", email: `signup-phone-${stamp}-${seq++}@example.com`, password: PASSWORD, phone });

	it("treats the number as optional, but a given one must be a valid Nigerian number", async () => {
		for (const phone of [undefined, "", "   "]) {
			const res = await signUp(phone);
			expect(res.status).toBe(201);
			const user = await prisma.user.findUniqueOrThrow({ where: { email: res.body.email } });
			userIds.push(user.id);
			expect(user.phone).toBeNull();
		}
		const bad = await signUp("12345");
		expect(bad.status).toBe(400);
		expect(bad.body.message).toMatch(/Nigerian mobile number/);
	});

	it("stores the number normalised and unverified; email OTP still verifies the account", async () => {
		const res = await signUp("0803 555 0101");
		expect(res.status).toBe(201);
		expect(res.body.requiresVerification).toBe(true);
		const user = await prisma.user.findUniqueOrThrow({ where: { email: res.body.email } });
		userIds.push(user.id);
		expect(user.phone).toBe("+2348035550101");
		expect(user.phoneVerifiedAt).toBeNull();
		expect(user.isEmailVerified).toBe(false);
	});
});

describe("with phone verification switched off (the launch default)", () => {
	beforeEach(() => {
		delete process.env.PHONE_VERIFICATION_ENABLED;
	});

	it("answers the SMS routes at once with no text sent, signed in or not", async () => {
		const c = await createCustomer();
		const before = smsSends.count;
		for (const res of [await sendCode(c), await verify(c, "123456"), await request(app).post("/api/user/phone/send-code").send({})]) {
			expect(res.status).toBe(404);
			expect(res.body).toMatchObject({ success: false, code: "PHONE_VERIFICATION_OFF" });
		}
		expect(smsSends.count).toBe(before);
		expect(await prisma.verificationCode.count({ where: { userId: c.user.id } })).toBe(0);
	});

	it("tells the storefront it's off, so no verify banner is shown", async () => {
		const c = await createCustomer();
		expect(await profile(c)).toMatchObject({ phone: c.user.phone, phoneVerified: false, phoneVerificationEnabled: false });
		process.env.PHONE_VERIFICATION_ENABLED = "true";
		expect(await profile(c)).toMatchObject({ phoneVerificationEnabled: true });
	});

	it("still lets a customer add or change their number (no code needed)", async () => {
		const c = await createCustomer(null);
		const before = smsSends.count;
		const phone = newPhone();
		const res = await c.as("put", "/api/user/phone").send({ phone, password: PASSWORD });
		expect(res.status).toBe(200);
		expect(await profile(c)).toMatchObject({ phone, phoneVerified: false });
		expect(smsSends.count).toBe(before);
	});
});

describe("phone verification", () => {
	it("reports phoneVerified:false on the profile until the SMS code is confirmed", async () => {
		const c = await createCustomer();
		expect(await profile(c)).toMatchObject({ phone: c.user.phone, phoneVerified: false });
		expect((await profile(c)).phoneVerifiedAt).toBeUndefined();

		const sent = await sendCode(c);
		expect(sent.status).toBe(200);
		expect(sent.body.message).not.toContain(c.user.phone);
		const code = lastCodeTo(c.user.phone!)!;
		expect(code).toMatch(/^\d{6}$/);

		// Only a hash is stored, tied to this number.
		const row = await prisma.verificationCode.findUniqueOrThrow({ where: { userId_purpose: { userId: c.user.id, purpose: "PHONE_VERIFY" } } });
		expect(row.target).toBe(c.user.phone);
		expect(row.codeHash).not.toContain(code);

		expect((await verify(c, wrongCode(code))).status).toBe(400);
		const ok = await verify(c, code);
		expect(ok.status).toBe(200);
		expect(ok.body.phoneVerified).toBe(true);
		expect(await profile(c)).toMatchObject({ phoneVerified: true });

		// Single use, and nothing more to send once verified.
		expect((await verify(c, code)).status).toBe(409);
		expect((await sendCode(c)).status).toBe(409);
	});

	it("verifies a number stored in an older format and saves it normalised", async () => {
		const c = await createCustomer("0803 555 0199");
		expect((await sendCode(c)).status).toBe(200);
		const code = lastCodeTo("+2348035550199")!;
		expect((await verify(c, code)).status).toBe(200);
		const user = await prisma.user.findUniqueOrThrow({ where: { id: c.user.id } });
		expect(user.phone).toBe("+2348035550199");
		expect(user.phoneVerifiedAt).not.toBeNull();
	});

	it("asks for a number first when the account has none", async () => {
		const c = await createCustomer(null);
		const res = await sendCode(c);
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("PHONE_REQUIRED");
		expect(await profile(c)).toMatchObject({ phoneVerified: false });
	});

	it(`burns the code after ${MAX_CODE_ATTEMPTS} wrong guesses`, async () => {
		const c = await createCustomer();
		await sendCode(c);
		const code = lastCodeTo(c.user.phone!)!;
		for (let i = 0; i < MAX_CODE_ATTEMPTS; i += 1) {
			expect((await verify(c, wrongCode(code))).status).toBe(400);
		}
		expect((await verify(c, code)).status).toBe(400);
		expect(await profile(c)).toMatchObject({ phoneVerified: false });
	});

	it("rejects an expired code", async () => {
		const c = await createCustomer();
		await sendCode(c);
		const code = lastCodeTo(c.user.phone!)!;
		await prisma.verificationCode.update({
			where: { userId_purpose: { userId: c.user.id, purpose: "PHONE_VERIFY" } },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		expect((await verify(c, code)).status).toBe(400);
	});

	it("doesn't leave a live code behind when the SMS can't be sent", async () => {
		const c = await createCustomer();
		failSms = true;
		const res = await sendCode(c);
		expect(res.status).toBe(502);
		expect(res.body.message).not.toMatch(/termii/i);
		expect(await prisma.verificationCode.count({ where: { userId: c.user.id } })).toBe(0);
	});
});

describe("changing the phone number", () => {
	const change = (c: Customer, body: Record<string, unknown>) => c.as("put", "/api/user/phone").send(body);

	it("needs the right password, and wrong ones count toward the sign-in lockout", async () => {
		const c = await createCustomer();
		const phone = newPhone();
		expect((await change(c, { phone })).status).toBe(400);
		expect((await change(c, { phone, password: "wrong-password" })).status).toBe(401);
		expect((await prisma.user.findUniqueOrThrow({ where: { id: c.user.id } })).failedLoginCount).toBe(1);
		expect((await change(c, { phone: "12345", password: PASSWORD })).status).toBe(400);
		expect((await prisma.user.findUniqueOrThrow({ where: { id: c.user.id } })).phone).toBe(c.user.phone);
	});

	it("resets verification and cancels any code sent to the old number", async () => {
		const c = await createCustomer();
		await sendCode(c);
		await verify(c, lastCodeTo(c.user.phone!)!);
		expect(await profile(c)).toMatchObject({ phoneVerified: true });

		// A code is pending for the new number when the customer changes it again.
		const second = newPhone();
		const changed = await change(c, { phone: second, password: PASSWORD });
		expect(changed.status).toBe(200);
		expect(changed.body).toMatchObject({ phone: second, phoneVerified: false });
		expect(await profile(c)).toMatchObject({ phone: second, phoneVerified: false });
		await sendCode(c);
		const pending = lastCodeTo(second)!;

		const third = newPhone();
		expect((await change(c, { phone: third, password: PASSWORD })).status).toBe(200);
		expect((await verify(c, pending)).status).toBe(400);
		expect(await profile(c)).toMatchObject({ phone: third, phoneVerified: false });

		// The new number verifies normally.
		await sendCode(c);
		expect((await verify(c, lastCodeTo(third)!)).status).toBe(200);
	});

	it("keeps an already verified number verified when it's saved again", async () => {
		const c = await createCustomer();
		await sendCode(c);
		await verify(c, lastCodeTo(c.user.phone!)!);
		const res = await change(c, { phone: c.user.phone!.replace("+234", "0"), password: PASSWORD });
		expect(res.status).toBe(200);
		expect(await profile(c)).toMatchObject({ phoneVerified: true });
	});
});

describe("one account per verified number", () => {
	it("lets unverified duplicates exist, but only one account can verify the number", async () => {
		const shared = newPhone();
		const a = await createCustomer(shared);
		const b = await createCustomer(shared);

		// Both can request codes while nobody has verified it.
		await sendCode(a);
		await sendCode(b);
		const codeB = lastCodeTo(shared)!;
		const codeA = [...texts].reverse().filter((t) => t.to === shared)[1].text.match(/\b(\d{6})\b/)![1];
		expect((await verify(a, codeA)).status).toBe(200);

		// B's code was valid, but the number is now verified elsewhere: generic answer, nothing about A.
		const refused = await verify(b, codeB);
		expect(refused.status).toBe(409);
		expect(refused.body.code).toBe("PHONE_UNAVAILABLE");
		expect(JSON.stringify(refused.body)).not.toContain(a.user.email);
		expect(await profile(b)).toMatchObject({ phoneVerified: false });

		// No further texts are spent on that number for B.
		const before = texts.length;
		expect((await sendCode(b)).status).toBe(409);
		expect(texts.length).toBe(before);

		// B can still save the number (unverified) and verify a different one.
		const other = newPhone();
		expect((await b.as("put", "/api/user/phone").send({ phone: other, password: PASSWORD })).status).toBe(200);
		await sendCode(b);
		expect((await verify(b, lastCodeTo(other)!)).status).toBe(200);
	});

	it("is enforced by the database, not just the route", async () => {
		const shared = newPhone();
		const a = await createCustomer(shared);
		const b = await createCustomer(shared);
		await prisma.user.update({ where: { id: a.user.id }, data: { phoneVerifiedAt: new Date() } });
		await expect(
			prisma.user.updateMany({ where: { id: b.user.id }, data: { phoneVerifiedAt: new Date() } }),
		).rejects.toMatchObject({ code: "P2002" });
	});
});

describe("SMS rate limits (shared database limiter)", () => {
	it("caps texts per number, not per account", async () => {
		process.env.RATE_LIMITS_IN_TESTS = "1";
		const a = await createCustomer();
		const b = await createCustomer();

		// Development allows 30 texts per number per hour (production: 3).
		let lastStatus = 0;
		let sentCount = 0;
		for (let i = 0; i < 31; i += 1) {
			lastStatus = (await sendCode(a)).status;
			if (lastStatus === 200) sentCount += 1;
		}
		expect(sentCount).toBe(30);
		expect(lastStatus).toBe(429);

		// Another number is unaffected.
		expect((await sendCode(b)).status).toBe(200);
	});
});
