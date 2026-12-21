import crypto from "crypto";

// Time-based one-time passwords (RFC 6238, the scheme authenticator apps use): HMAC-SHA1 over
// the number of 30-second steps since 1970, cut to 6 digits. Secrets are 20 random bytes,
// written in base32 for the authenticator.

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of now that are still accepted, for clock drift between server and phone. */
export const TOTP_WINDOW = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const base32Encode = (bytes: Buffer) => {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
	return out;
};

export const base32Decode = (text: string) => {
	const clean = text.toUpperCase().replace(/[\s=-]/g, "");
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const char of clean) {
		const index = BASE32.indexOf(char);
		if (index === -1) throw new Error("Invalid base32");
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	return Buffer.from(out);
};

/** A new random secret, base32. */
export const generateTotpSecret = () => base32Encode(crypto.randomBytes(20));

export const totpStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_STEP_SECONDS);

/** The code for one time step (RFC 4226 dynamic truncation). `digits` and `algorithm` are for the RFC test vectors. */
export const totpCode = (secret: Buffer, step: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1") => {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step));
	const hmac = crypto.createHmac(algorithm, secret).update(counter).digest();
	const offset = hmac[hmac.length - 1] & 0x0f;
	const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
	return String(binary % 10 ** digits).padStart(digits, "0");
};

/**
 * Checks a 6-digit code against now ± TOTP_WINDOW steps. Returns the matching step, or null.
 * Steps at or before `lastStep` are refused, so a code (or an older one) can't be used twice.
 */
export const matchTotp = (secretBase32: string, code: unknown, lastStep: number | null, now = Date.now()) => {
	const given = typeof code === "string" || typeof code === "number" ? String(code).replace(/\s/g, "") : "";
	if (!/^\d{6}$/.test(given)) return null;
	const secret = base32Decode(secretBase32);
	const current = totpStep(now);
	for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step++) {
		if (lastStep !== null && step <= lastStep) continue;
		const expected = totpCode(secret, step);
		if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return step;
	}
	return null;
};

/** The otpauth:// link an authenticator app reads from the QR code. */
export const otpauthUri = (secretBase32: string, account: string, issuer = "enewa_collection") => {
	const label = encodeURIComponent(`${issuer}:${account}`);
	const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) });
	return `otpauth://totp/${label}?${params.toString()}`;
};
