import { NextFunction, Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import { clearFailedLogins, isLoginLocked, loginLockedBody, recordFailedLogin } from "../../utils/login-guard";
import { clearVerificationCode, consumeVerificationCode, issueVerificationCode } from "../../utils/verification-code";
import { INVALID_PHONE_MESSAGE, maskPhone, normalizeNigerianPhone } from "../../utils/phone";
import { sendSms } from "../../utils/sms/termii";
import { phoneVerificationEnabled } from "../../config/features";

// Phone verification for signed-in customers: a 6-digit SMS code (hashed, 10-minute expiry,
// 5 attempts) confirms the number on the account. Changing the number needs the password and
// resets verification. Nothing here blocks browsing or checkout.

const PHONE_CODE_TTL_MINUTES = 10;
const GENERIC_ERROR = "Something went wrong. Please try again.";

// A verified number belongs to one account (partial unique index on User.phone). Same answer
// whichever way the conflict is found, and nothing about the other account.
const phoneUnavailable = (res: Response) =>
	res.status(409).json({
		success: false,
		code: "PHONE_UNAVAILABLE",
		message: "This number can't be verified on this account. Please use a different number.",
	});

const signInAgain = (res: Response) => res.status(401).json({ success: false, message: "Please sign in again" });

/**
 * Runs first on the SMS routes: with phone verification switched off they answer at once,
 * so nothing is sent and nobody is left waiting for a text.
 */
export const requirePhoneVerification = (_req: Request, res: Response, next: NextFunction) => {
	if (phoneVerificationEnabled()) return next();
	return res.status(404).json({
		success: false,
		code: "PHONE_VERIFICATION_OFF",
		message: "Phone verification isn't available.",
	});
};

/**
 * Loads the signed-in customer's own number into res.locals.phone (normalised) for the send and
 * verify routes, so their per-number rate limits key on the number that gets the text.
 */
export const loadCustomerPhone = async (req: Request, res: Response, next: NextFunction) => {
	try {
		const userId = req.user?.id;
		if (!userId) return signInAgain(res);

		const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true, phoneVerifiedAt: true } });
		if (!user) return signInAgain(res);

		const phone = normalizeNigerianPhone(user.phone ?? "");
		if (!phone) {
			return res.status(400).json({
				success: false,
				code: "PHONE_REQUIRED",
				message: "Add a Nigerian mobile number to your account first.",
			});
		}
		if (user.phoneVerifiedAt) {
			return res.status(409).json({ success: false, code: "PHONE_ALREADY_VERIFIED", message: "Your phone number is already verified." });
		}
		// Verified on another account: don't spend a text on a code that can't be used.
		const takenElsewhere = await prisma.user.count({
			where: { phone, phoneVerifiedAt: { not: null }, NOT: { id: userId } },
		});
		if (takenElsewhere > 0) {
			return phoneUnavailable(res);
		}

		res.locals.phone = phone;
		// What's stored, so verification only lands if the number hasn't changed in the meantime.
		res.locals.storedPhone = user.phone;
		return next();
	} catch (error: any) {
		console.error("Load customer phone error:", error?.message);
		return res.status(500).json({ success: false, message: GENERIC_ERROR });
	}
};

/** POST /api/user/phone/send-code: texts a new code to the customer's number. */
export const sendPhoneCode = async (req: Request, res: Response) => {
	const userId = req.user!.id;
	const phone = res.locals.phone as string;
	try {
		const code = await issueVerificationCode(userId, "PHONE_VERIFY", phone, PHONE_CODE_TTL_MINUTES);
		try {
			await sendSms(
				phone,
				`Your enewa_collection verification code is ${code}. It expires in ${PHONE_CODE_TTL_MINUTES} minutes. Don't share it with anyone.`,
			);
		} catch (error: any) {
			// The customer never got it, so don't leave a live code behind.
			await clearVerificationCode(userId, "PHONE_VERIFY");
			console.error("Phone code send failed:", error?.message);
			return res.status(502).json({ success: false, message: "We couldn't send the code right now. Please try again later." });
		}

		return res.status(200).json({
			success: true,
			message: `We've sent a 6-digit code to ${maskPhone(phone)}. It expires in ${PHONE_CODE_TTL_MINUTES} minutes.`,
		});
	} catch (error: any) {
		console.error("Send phone code error:", error?.message);
		return res.status(500).json({ success: false, message: GENERIC_ERROR });
	}
};

/** POST /api/user/phone/verify { code }: confirms the number. */
export const verifyPhoneCode = async (req: Request, res: Response) => {
	const userId = req.user!.id;
	const phone = res.locals.phone as string;
	try {
		const valid = await consumeVerificationCode(userId, "PHONE_VERIFY", phone, req.body?.code);
		if (!valid) {
			return res.status(400).json({ success: false, message: "Invalid or expired code. Request a new one and try again." });
		}

		// Only if the number is still the one the code was sent to. If another account verified it
		// meanwhile, the unique index refuses this one.
		let updated: { count: number };
		try {
			updated = await prisma.user.updateMany({
				where: { id: userId, phone: res.locals.storedPhone },
				data: { phone, phoneVerifiedAt: new Date() },
			});
		} catch (error: any) {
			if (error?.code === "P2002") return phoneUnavailable(res);
			throw error;
		}
		if (updated.count === 0) {
			return res.status(409).json({ success: false, message: "Your phone number changed. Request a new code." });
		}

		return res.status(200).json({ success: true, phoneVerified: true, message: "Your phone number is verified." });
	} catch (error: any) {
		console.error("Verify phone code error:", error?.message);
		return res.status(500).json({ success: false, message: GENERIC_ERROR });
	}
};

/** PUT /api/user/phone { phone, password }: adds or changes the number; it then needs verifying again. */
export const changePhone = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) return signInAgain(res);

		const { phone: phoneInput, password } = req.body ?? {};
		if (typeof password !== "string" || !password) {
			return res.status(400).json({ success: false, message: "Enter your password to change your phone number." });
		}
		const phone = normalizeNigerianPhone(phoneInput);
		if (!phone) {
			return res.status(400).json({ success: false, message: INVALID_PHONE_MESSAGE });
		}

		const user = await prisma.user.findUnique({
			where: { id: userId },
			select: { id: true, password: true, phone: true, phoneVerifiedAt: true, failedLoginCount: true, loginLockedUntil: true },
		});
		if (!user) return signInAgain(res);
		if (isLoginLocked(user)) {
			return res.status(429).json(loginLockedBody);
		}

		// Wrong passwords count toward the sign-in lockout, so a stolen session can't guess it.
		if (!(await comparePasswords(password, user.password))) {
			await recordFailedLogin(user.id);
			return res.status(401).json({ success: false, message: "Incorrect password" });
		}
		await clearFailedLogins(user);

		if (normalizeNigerianPhone(user.phone ?? "") === phone && user.phoneVerifiedAt) {
			return res.status(200).json({ success: true, phone, phoneVerified: true, message: "That number is already verified on your account." });
		}

		await prisma.user.update({ where: { id: userId }, data: { phone, phoneVerifiedAt: null } });
		await clearVerificationCode(userId, "PHONE_VERIFY");

		return res.status(200).json({
			success: true,
			phone,
			phoneVerified: false,
			message: "Phone number saved. Verify it with the code we text you.",
		});
	} catch (error: any) {
		console.error("Change phone error:", error?.message);
		return res.status(500).json({ success: false, message: GENERIC_ERROR });
	}
};
