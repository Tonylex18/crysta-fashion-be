import crypto from "crypto";
import jwt, { JwtPayload } from "jsonwebtoken";
import { ENV } from "../../config/env";
import { prisma } from "../../utils/prisma";
import { generateTotpSecret, matchTotp, otpauthUri } from "../../utils/totp";
import { openSecret, sealSecret } from "../../utils/secret-box";
import { revokeSessions } from "../../utils/auth-session";

// Admin two-step sign-in. After the right password the admin gets a short-lived challenge token
// (not a session). With 2FA set up it is exchanged for a session with a code from the
// authenticator, or one recovery code; without it, the admin must set it up first.

export const CHALLENGE_TTL_SECONDS = 5 * 60;
export const RECOVERY_CODE_COUNT = 10;
const CHALLENGE_AUDIENCE = "admin-2fa-challenge";

export type ChallengePurpose = "verify" | "setup";

const jwtSecret = () => {
	if (!ENV.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
	return ENV.JWT_SECRET;
};

/** Bound to the admin and their token version, so a password change or sign-out-everywhere voids it. */
export const signChallenge = (user: { id: string; tokenVersion: number }, purpose: ChallengePurpose) =>
	jwt.sign({ typ: "2fa", purpose, tv: user.tokenVersion }, jwtSecret(), {
		subject: user.id,
		audience: CHALLENGE_AUDIENCE,
		expiresIn: CHALLENGE_TTL_SECONDS,
	});

/** The admin a valid, unexpired challenge of this purpose belongs to; null otherwise. */
export const readChallenge = async (token: unknown, purpose: ChallengePurpose) => {
	if (typeof token !== "string" || !token) return null;
	try {
		const payload = jwt.verify(token, jwtSecret(), { audience: CHALLENGE_AUDIENCE }) as JwtPayload;
		if (payload.typ !== "2fa" || payload.purpose !== purpose || typeof payload.sub !== "string") return null;
		const user = await prisma.user.findUnique({ where: { id: payload.sub } });
		if (!user || user.role !== "ADMIN" || user.tokenVersion !== payload.tv) return null;
		return user;
	} catch {
		return null;
	}
};

// ---- Set-up --------------------------------------------------------------------------------

/** Starts (or restarts) set-up: a new pending secret. Returns what the authenticator needs. */
export const startTotpSetup = async (user: { id: string; email: string }) => {
	const secret = generateTotpSecret();
	await prisma.user.update({ where: { id: user.id }, data: { totpPendingSecret: sealSecret(secret) } });
	return { secret, otpauthUri: otpauthUri(secret, user.email) };
};

/**
 * Confirms set-up with a code from the new secret: turns 2FA on and returns a fresh set of
 * recovery codes (shown once). Null if there is no pending secret or the code is wrong.
 */
export const confirmTotpSetup = async (userId: string, code: unknown) => {
	const user = await prisma.user.findUnique({ where: { id: userId }, select: { totpPendingSecret: true } });
	if (!user?.totpPendingSecret) return null;
	const secret = openSecret(user.totpPendingSecret);
	const step = matchTotp(secret, code, null);
	if (step === null) return null;
	const codes = newRecoveryCodes();
	await prisma.$transaction([
		prisma.user.update({
			where: { id: userId },
			data: { totpSecret: user.totpPendingSecret, totpPendingSecret: null, totpEnabledAt: new Date(), totpLastStep: step },
		}),
		prisma.adminRecoveryCode.deleteMany({ where: { userId } }),
		prisma.adminRecoveryCode.createMany({ data: codes.map((plain) => ({ userId, codeHash: hashRecoveryCode(plain) })) }),
	]);
	return codes;
};

// ---- Codes at sign-in ----------------------------------------------------------------------

/**
 * Accepts a code from the authenticator. The step is saved conditionally, so the same code (or
 * an earlier one) can't be used twice, even by two requests at once.
 */
export const useTotpCode = async (user: { id: string; totpSecret: string | null; totpLastStep: number | null }, code: unknown) => {
	if (!user.totpSecret) return false;
	const step = matchTotp(openSecret(user.totpSecret), code, user.totpLastStep);
	if (step === null) return false;
	const { count } = await prisma.user.updateMany({
		where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
		data: { totpLastStep: step },
	});
	return count === 1;
};

// Recovery codes: 10 letters/digits from an alphabet without look-alikes, shown as xxxxx-xxxxx.
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const newRecoveryCode = () => {
	const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)]).join("");
	return `${chars.slice(0, 5)}-${chars.slice(5)}`;
};
const newRecoveryCodes = () => Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);

const recoveryKey = () => {
	if (ENV.CODE_HASH_SECRET) return ENV.CODE_HASH_SECRET;
	if (ENV.NODE_ENV === "production") throw new Error("CODE_HASH_SECRET is not set");
	return "crysta-dev-only-code-hash-secret";
};
const normaliseRecoveryCode = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9]/g, "");
const hashRecoveryCode = (plain: string) =>
	crypto.createHmac("sha256", recoveryKey()).update(`admin-recovery:${normaliseRecoveryCode(plain)}`).digest("hex");

/** Uses one recovery code (case, spaces and dashes don't matter). Each works once. */
export const useRecoveryCode = async (userId: string, code: unknown) => {
	if (typeof code !== "string" || normaliseRecoveryCode(code).length !== 10) return false;
	const { count } = await prisma.adminRecoveryCode.updateMany({
		where: { userId, codeHash: hashRecoveryCode(code), usedAt: null },
		data: { usedAt: new Date() },
	});
	return count === 1;
};

/** Replaces every recovery code with a new set (returned once). */
export const replaceRecoveryCodes = async (userId: string) => {
	const codes = newRecoveryCodes();
	await prisma.$transaction([
		prisma.adminRecoveryCode.deleteMany({ where: { userId } }),
		prisma.adminRecoveryCode.createMany({ data: codes.map((plain) => ({ userId, codeHash: hashRecoveryCode(plain) })) }),
	]);
	return codes;
};

export const unusedRecoveryCodeCount = (userId: string) => prisma.adminRecoveryCode.count({ where: { userId, usedAt: null } });

/** Server-side reset (npm run reset-admin-2fa): the admin sets 2FA up again at the next sign-in. */
export const resetTotp = async (userId: string) => {
	await prisma.$transaction([
		prisma.adminRecoveryCode.deleteMany({ where: { userId } }),
		prisma.user.update({
			where: { id: userId },
			data: { totpSecret: null, totpPendingSecret: null, totpEnabledAt: null, totpLastStep: null },
		}),
	]);
	// Signs the admin out everywhere (and voids open challenges), in case the lost phone is in use.
	await revokeSessions(userId);
};

