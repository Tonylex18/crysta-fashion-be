import crypto from "crypto";
import { ENV } from "../config/env";

// Encrypts small secrets at rest (admin TOTP secrets) with AES-256-GCM. The key is
// TOTP_ENCRYPTION_KEY: 32 random bytes, base64. Losing it makes every stored secret unreadable,
// so every admin would have to set up two-step sign-in again (npm run reset-admin-2fa).
// Stored form: v1.<iv>.<tag>.<ciphertext>, each base64url.

const DEV_FALLBACK_KEY = crypto.createHash("sha256").update("crysta-dev-only-totp-key").digest();
let warnedFallback = false;

const key = () => {
	const raw = ENV.TOTP_ENCRYPTION_KEY;
	if (raw) {
		const decoded = Buffer.from(raw, "base64");
		if (decoded.length !== 32) throw new Error("TOTP_ENCRYPTION_KEY must be 32 bytes, base64");
		return decoded;
	}
	if (ENV.NODE_ENV === "production") throw new Error("TOTP_ENCRYPTION_KEY is not set");
	if (!warnedFallback) {
		warnedFallback = true;
		console.warn("TOTP_ENCRYPTION_KEY is not set: using a development-only key.");
	}
	return DEV_FALLBACK_KEY;
};

export const sealSecret = (plain: string) => {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
	const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
};

/** Throws if the value was tampered with or sealed with another key. */
export const openSecret = (sealed: string) => {
	const [version, iv, tag, data] = sealed.split(".");
	if (version !== "v1" || !iv || !tag || !data) throw new Error("Unreadable sealed secret");
	const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
	decipher.setAuthTag(Buffer.from(tag, "base64url"));
	return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
};
