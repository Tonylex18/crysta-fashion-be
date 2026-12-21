import request from "supertest";
import { prisma } from "../utils/prisma";
import { base32Decode, totpCode, totpStep } from "../utils/totp";

// For tests: signs an admin in through both steps (password, then two-step sign-in, setting it
// up on the first sign-in). Secrets are remembered per email for later sign-ins.

const ORIGIN = "http://localhost:5174";
const secrets = new Map<string, string>();

export const currentCode = (secret: string) => totpCode(base32Decode(secret), totpStep());

/** The session body (accessToken, reauthToken, ...) plus the headers of the final response. */
export const adminSignIn = async (app: Parameters<typeof request>[0], email: string, password: string) => {
	const login = await request(app).post("/api/admin/admin-login").set("Origin", ORIGIN).send({ email, password });
	if (login.status !== 200 || !login.body.challengeToken) return login;
	const { challengeToken } = login.body;

	if (login.body.twoFactor === "setup") {
		const setup = await request(app).post("/api/admin/auth/2fa/setup").set("Origin", ORIGIN).send({ challengeToken });
		secrets.set(email, setup.body.secret);
		return request(app).post("/api/admin/auth/2fa/enable").set("Origin", ORIGIN).send({ challengeToken, code: currentCode(setup.body.secret) });
	}

	const secret = secrets.get(email);
	if (!secret) throw new Error(`adminSignIn: no known secret for ${email}`);
	// Several sign-ins in one 30-second step would reuse the code, which is refused by design.
	await prisma.user.update({ where: { email }, data: { totpLastStep: null } });
	return request(app).post("/api/admin/auth/2fa/verify").set("Origin", ORIGIN).send({ challengeToken, code: currentCode(secret) });
};
