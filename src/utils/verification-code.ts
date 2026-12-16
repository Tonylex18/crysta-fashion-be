import crypto from "crypto";
import { ENV } from "../config/env";
import { prisma } from "./prisma";
import type { VerificationPurpose } from "../generated/prisma/client";

// Short numeric one-time codes (password reset, phone verification). Only an HMAC of the code is
// stored, keyed by CODE_HASH_SECRET, so a database leak doesn't reveal usable codes. Each user has
// at most one active code per purpose; a code only works for the target it was sent to, expires,
// and is burnt after MAX_CODE_ATTEMPTS wrong guesses.

export const MAX_CODE_ATTEMPTS = 5;
const CODE_DIGITS = 6;

const DEV_FALLBACK_SECRET = "crysta-dev-only-code-hash-secret";
let warnedFallback = false;

const hashKey = () => {
	if (ENV.CODE_HASH_SECRET) return ENV.CODE_HASH_SECRET;
	if (ENV.NODE_ENV === "production") throw new Error("CODE_HASH_SECRET is not set");
	if (!warnedFallback) {
		warnedFallback = true;
		console.warn("CODE_HASH_SECRET is not set: using a development-only key.");
	}
	return DEV_FALLBACK_SECRET;
};

const hashCode = (userId: string, purpose: VerificationPurpose, target: string, code: string) =>
	crypto.createHmac("sha256", hashKey()).update(`${purpose}:${userId}:${target}:${code}`).digest("hex");

const normalizeCode = (code: unknown) => (typeof code === "string" || typeof code === "number" ? String(code).trim() : "");

/** Creates a new code for this user/purpose/target, replacing any earlier one. Returns the plain code to send. */
export const issueVerificationCode = async (
	userId: string,
	purpose: VerificationPurpose,
	target: string,
	ttlMinutes: number,
) => {
	const code = crypto.randomInt(0, 10 ** CODE_DIGITS).toString().padStart(CODE_DIGITS, "0");
	const data = {
		target,
		codeHash: hashCode(userId, purpose, target, code),
		expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
		attempts: 0,
	};
	await prisma.verificationCode.upsert({
		where: { userId_purpose: { userId, purpose } },
		create: { userId, purpose, ...data },
		update: { ...data, createdAt: new Date() },
	});
	return code;
};

/**
 * Checks a submitted code. Every check uses up one attempt before comparing (so parallel guesses
 * can't exceed the cap). A correct code is consumed. Returns false for wrong, expired, exhausted,
 * missing or wrong-target codes alike, so callers can only give one generic error.
 */
export const consumeVerificationCode = async (
	userId: string,
	purpose: VerificationPurpose,
	target: string,
	submitted: unknown,
) => {
	const code = normalizeCode(submitted);
	if (!new RegExp(`^\\d{${CODE_DIGITS}}$`).test(code)) return false;

	const claimed = await prisma.verificationCode.updateMany({
		where: { userId, purpose, target, attempts: { lt: MAX_CODE_ATTEMPTS }, expiresAt: { gt: new Date() } },
		data: { attempts: { increment: 1 } },
	});
	if (claimed.count === 0) return false;

	const row = await prisma.verificationCode.findUnique({ where: { userId_purpose: { userId, purpose } } });
	if (!row) return false;
	const expected = Buffer.from(row.codeHash, "hex");
	const actual = Buffer.from(hashCode(userId, purpose, target, code), "hex");
	if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;

	// Delete only this exact code, so a code issued meanwhile isn't removed.
	const consumed = await prisma.verificationCode.deleteMany({ where: { id: row.id, codeHash: row.codeHash } });
	return consumed.count === 1;
};

export const clearVerificationCode = (userId: string, purpose: VerificationPurpose) =>
	prisma.verificationCode.deleteMany({ where: { userId, purpose } });
