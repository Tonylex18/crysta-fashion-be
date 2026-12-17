import { Request, Response } from "express";
import validator from "validator";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { revokeSessions } from "../../utils/auth-session";
import { consumeVerificationCode, issueVerificationCode } from "../../utils/verification-code";
import sendEmail from "../../utils/sendMail/nodeMailer";
import { renderEmailTemplate, renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import { Role } from "../../shared/enums/user-role.enum";

// Forgot password for storefront customers: an emailed 6-digit code, then code + new password.
// Responses never say whether an account exists. Admin accounts can't be reset this way.

const RESET_CODE_TTL_MINUTES = 15;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const REQUEST_ACCEPTED = {
	success: true,
	message: "If an account exists for that email, we've sent a password reset code to it.",
};
const INVALID_CODE = { success: false, message: "Invalid or expired code. Request a new one and try again." };

const normalizeEmail = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");

const findCustomer = (email: string) =>
	prisma.user.findFirst({
		where: { email: { equals: email, mode: "insensitive" }, role: Role.USER },
		select: { id: true, email: true },
	});

// Sent in the background: the response must not take longer when the account exists.
const sendInBackground = (to: string, subject: string, text: string, html: string) => {
	void sendEmail(to, subject, text, html).catch((error: Error) => {
		console.error("Password reset email failed:", error?.message);
	});
};

/** POST /user/forgot-password { email, turnstileToken } */
export const requestPasswordReset = async (req: Request, res: Response) => {
	try {
		const email = normalizeEmail(req.body?.email);
		if (!validator.isEmail(email)) {
			return res.status(400).json({ success: false, message: "Please enter a valid email" });
		}

		const user = await findCustomer(email);
		if (user) {
			const code = await issueVerificationCode(user.id, "PASSWORD_RESET", user.email, RESET_CODE_TTL_MINUTES);
			sendInBackground(
				user.email,
				"Your enewa_collection password reset code",
				`Your password reset code is ${code}. It expires in ${RESET_CODE_TTL_MINUTES} minutes. If you didn't ask to reset your password, ignore this email.`,
				renderOtpEmailTemplate({
					title: "Reset your password",
					summary: `Use this code to set a new password. It expires in ${RESET_CODE_TTL_MINUTES} minutes.`,
					otp: code,
				}),
			);
		}
		return res.status(200).json(REQUEST_ACCEPTED);
	} catch (error: any) {
		console.error("Password reset request error:", error?.message);
		return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
	}
};

/** POST /user/reset-password { email, code, newPassword } */
export const resetPassword = async (req: Request, res: Response) => {
	try {
		const email = normalizeEmail(req.body?.email);
		const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
		if (!validator.isEmail(email) || !req.body?.code) {
			return res.status(400).json(INVALID_CODE);
		}
		if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
			return res.status(400).json({
				success: false,
				message: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters long`,
			});
		}

		const user = await findCustomer(email);
		if (!user || !(await consumeVerificationCode(user.id, "PASSWORD_RESET", user.email, req.body.code))) {
			return res.status(400).json(INVALID_CODE);
		}

		const hashed = hashPassword(newPassword);
		await prisma.user.update({
			where: { id: user.id },
			data: {
				password: hashed,
				passwordHash: hashed,
				// The code proves the user controls this inbox.
				isEmailVerified: true,
				failedLoginCount: 0,
				loginLockedUntil: null,
			},
		});
		// Sign out every existing session: whoever had the old password is cut off.
		await revokeSessions(user.id);

		sendInBackground(
			user.email,
			"Your enewa_collection password was changed",
			"Your enewa_collection password was just changed and you were signed out everywhere. If this wasn't you, reset your password now and contact us.",
			renderEmailTemplate({
				preheader: "Your password was changed",
				eyebrow: "Security",
				title: "Your password was changed",
				summary: "You were signed out on all devices. Sign in again with your new password.",
				paragraphs: ["If you didn't do this, reset your password straight away and contact our support team."],
			}),
		);

		return res.status(200).json({ success: true, message: "Your password has been reset. Please sign in." });
	} catch (error: any) {
		console.error("Password reset error:", error?.message);
		return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
	}
};
