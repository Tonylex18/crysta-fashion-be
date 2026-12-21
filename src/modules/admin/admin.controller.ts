import { Request, Response } from "express";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import validator from "validator";
import { generateOtp } from "../../utils/otpGenerate/otp.generate";
import { hashPassword } from "../../utils/password.util";
import { Role } from "../../shared/enums/user-role.enum";
import sendEmail from "../../utils/sendMail/nodeMailer";
import { renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import { prisma } from "../../utils/prisma";
import { issueSessionWithId, markPasswordConfirmed, passwordConfirmedUntil, refreshSession, signOutSession } from "../../utils/auth-session";
import { clearFailedLogins, isLoginLocked, loginLockedBody, recordFailedLogin } from "../../utils/login-guard";
import {
  CHALLENGE_TTL_SECONDS,
  confirmTotpSetup,
  readChallenge,
  replaceRecoveryCodes,
  signChallenge,
  startTotpSetup,
  unusedRecoveryCodeCount,
  useRecoveryCode,
  useTotpCode,
} from "./admin-2fa.service";

const sanitizeUser = (user: any) => {
  const {
    password, passwordHash, otp, otpExpiration, tokenVersion, failedLoginCount, loginLockedUntil,
    totpSecret, totpPendingSecret, totpLastStep,
    ...safe
  } = user;
  return safe;
};

// One answer for unknown email, non-admin and wrong password, so the login can't be used to find accounts.
const INVALID_ADMIN_LOGIN = {
  success: false,
  message: "Invalid email or password",
};

// Compared against when the account doesn't exist, so every failure costs one bcrypt compare.
const DUMMY_PASSWORD_HASH = hashPassword(`no-such-account-${Math.random()}`);

// Login a user
export const AdminLogin = async (req: Request, res: Response) => {
  const { email, password } = req.body;

  try {
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({
        success: false,
        message: "Please provide all data",
      });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (user && isLoginLocked(user)) {
      return res.status(429).json(loginLockedBody);
    }
    const isPasswordMatch = await comparePasswords(password, user?.password || DUMMY_PASSWORD_HASH);

    if (!user || !isPasswordMatch || user.role !== Role.ADMIN) {
      if (user && !isPasswordMatch) {
        await recordFailedLogin(user.id);
      }
      return res.status(401).json(INVALID_ADMIN_LOGIN);
    }
    await clearFailedLogins(user);

    // Only reached with the right admin password, so it reveals nothing to a guesser.
    if (!user.isEmailVerified) {
      return res.status(403).json({
        success: false,
        message: "Email not verified. Please verify your email to login.",
      });
    }

    // The password is right, but there is no session yet: the second step comes first. An admin
    // without two-step sign-in must set it up now.
    const purpose = user.totpEnabledAt ? "verify" : "setup";
    return res.status(200).json({
      success: true,
      twoFactor: purpose === "verify" ? "required" : "setup",
      challengeToken: signChallenge(user, purpose),
      challengeExpiresIn: CHALLENGE_TTL_SECONDS,
    });
  } catch (error: any) {
    console.error("Login error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred signing in",
      error: error.message,
    });
  }
};

/**
 * Starts the admin's session after both steps. Signing in with the password and the two-step
 * code counts as a password confirmation, so the session starts confirmed for 5 minutes
 * (sensitive actions don't ask again); reauthUntil says until when.
 */
const completeSignIn = async (res: Response, user: Parameters<typeof issueSessionWithId>[1] & Record<string, unknown>, extra: object = {}) => {
  const { session, sessionId } = await issueSessionWithId(res, user, "admin", { passwordConfirmed: true });
  return res.status(200).json({
    success: true,
    message: "Login successful",
    ...session,
    user: sanitizeUser(user),
    reauthUntil: await passwordConfirmedUntil(user.id, sessionId),
    ...extra,
  });
};

const CHALLENGE_EXPIRED = { success: false, message: "Your sign-in has expired. Please sign in again." };
const WRONG_CODE = { success: false, message: "That code didn't work. Check your authenticator and try again." };

/** POST /api/admin/auth/2fa/setup { challengeToken }: a new secret for the authenticator. */
export const startTwoFactorSetup = async (req: Request, res: Response) => {
  try {
    const user = await readChallenge(req.body?.challengeToken, "setup");
    if (!user || user.totpEnabledAt) return res.status(401).json(CHALLENGE_EXPIRED);
    return res.status(200).json({ success: true, ...(await startTotpSetup(user)) });
  } catch (error: any) {
    console.error("Admin 2FA setup error:", error?.name);
    return res.status(500).json({ success: false, message: "An error occurred setting up two-step sign-in" });
  }
};

/**
 * POST /api/admin/auth/2fa/enable { challengeToken, code }: confirms set-up with a code from the
 * new secret, turns two-step sign-in on and signs in. The recovery codes are returned only here.
 */
export const confirmTwoFactorSetup = async (req: Request, res: Response) => {
  try {
    const user = await readChallenge(req.body?.challengeToken, "setup");
    if (!user || user.totpEnabledAt) return res.status(401).json(CHALLENGE_EXPIRED);
    if (isLoginLocked(user)) return res.status(429).json(loginLockedBody);
    const recoveryCodes = await confirmTotpSetup(user.id, req.body?.code);
    if (!recoveryCodes) {
      await recordFailedLogin(user.id);
      return res.status(401).json(WRONG_CODE);
    }
    await clearFailedLogins(user);
    const enabled = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    return completeSignIn(res, enabled, { recoveryCodes });
  } catch (error: any) {
    console.error("Admin 2FA enable error:", error?.name);
    return res.status(500).json({ success: false, message: "An error occurred setting up two-step sign-in" });
  }
};

/**
 * POST /api/admin/auth/2fa/verify { challengeToken, code } or { challengeToken, recoveryCode }:
 * the second step. Wrong codes count toward the same lockout as wrong passwords.
 */
export const verifyTwoFactor = async (req: Request, res: Response) => {
  try {
    const user = await readChallenge(req.body?.challengeToken, "verify");
    if (!user || !user.totpEnabledAt) return res.status(401).json(CHALLENGE_EXPIRED);
    if (isLoginLocked(user)) return res.status(429).json(loginLockedBody);
    const { code, recoveryCode } = req.body ?? {};
    const usedRecovery = !code && Boolean(recoveryCode);
    const ok = code ? await useTotpCode(user, code) : usedRecovery ? await useRecoveryCode(user.id, recoveryCode) : false;
    if (!ok) {
      await recordFailedLogin(user.id);
      return res.status(401).json(WRONG_CODE);
    }
    await clearFailedLogins(user);
    return completeSignIn(res, user, usedRecovery ? { recoveryCodesLeft: await unusedRecoveryCodeCount(user.id) } : {});
  } catch (error: any) {
    console.error("Admin 2FA verify error:", error?.name);
    return res.status(500).json({ success: false, message: "An error occurred signing in" });
  }
};

/** GET /api/admin/2fa: whether two-step sign-in is on and how many recovery codes are left. */
export const getTwoFactorStatus = async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { totpEnabledAt: true } });
    return res.status(200).json({
      success: true,
      data: { enabled: Boolean(user?.totpEnabledAt), enabledAt: user?.totpEnabledAt ?? null, recoveryCodesLeft: await unusedRecoveryCodeCount(req.user!.id) },
    });
  } catch (error: any) {
    console.error("Admin 2FA status error:", error?.name);
    return res.status(500).json({ success: false, message: "An error occurred loading two-step sign-in" });
  }
};

/**
 * POST /api/admin/2fa/recovery-codes { code }: a new set of recovery codes (the old ones stop
 * working). Needs the password re-check (re-auth grant) and a current authenticator code.
 */
export const regenerateRecoveryCodes = async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.totpEnabledAt) return res.status(409).json({ success: false, message: "Two-step sign-in is not set up" });
    if (isLoginLocked(user)) return res.status(429).json(loginLockedBody);
    if (!(await useTotpCode(user, req.body?.code))) {
      await recordFailedLogin(user.id);
      return res.status(401).json(WRONG_CODE);
    }
    await clearFailedLogins(user);
    return res.status(200).json({ success: true, recoveryCodes: await replaceRecoveryCodes(user.id) });
  } catch (error: any) {
    console.error("Admin recovery codes error:", error?.name);
    return res.status(500).json({ success: false, message: "An error occurred creating recovery codes" });
  }
};

// Admin Sign Up
export const AdminSignUP = async (req: Request, res: Response) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: "Please provide all data",
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email",
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 8 characters long",
      });
    }

    const exists = await prisma.user.findUnique({ where: { email } });
    if (exists) {
      return res.status(409).json({
        success: false,
        message: "User already exists",
      });
    }

    const { otp, otpExpiration } = generateOtp();
    const hashedPassword = hashPassword(password);

    const newUser = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        passwordHash: hashedPassword,
        otp,
        otpExpiration,
        isEmailVerified: false,
        role: Role.ADMIN,
      },
    });

    // The caller is an existing admin creating someone else's account: no session
    // is issued for the new admin here (that would also overwrite the caller's cookie).
    // The new admin verifies their email with the OTP, then signs in normally.
    const subject = "Email Verification OTP";
    const text = `Your OTP for email verification is: ${otp}`;
    const html = renderOtpEmailTemplate({
      title: "Verify your admin email",
      summary: "Use this verification code to confirm your admin account before accessing the enewa_collection dashboard.",
      otp,
      action: {
        label: "Open admin panel",
        url: process.env.FRONTEND_URL || "http://localhost:5173",
      },
    });
    await sendEmail(email, subject, text, html);

    return res.status(201).json({
      success: true,
      message:
        "Admin created. They must verify their email with the OTP sent to them before signing in.",
      user: sanitizeUser(newUser),
    });
  } catch (error: any) {
    console.error("Admin signup error:", error?.message);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

// verify email
export const verifyEmail = async (req: Request, res: Response) => {
  const { email, otp } = req.body;

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    // These endpoints are for admin accounts only; customers use /api/user.
    if (!user || user.role !== Role.ADMIN) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: "Email is already verified",
      });
    }

    const otpNumber = Number(otp);

    if (
      user.otp === otpNumber &&
      user.otpExpiration &&
      new Date(user.otpExpiration).getTime() > Date.now()
    ) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isEmailVerified: true,
          otp: null,
          otpExpiration: null,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Email verified successfully!",
      });
    }

    return res.status(400).json({
      success: false,
      message: "Invalid OTP or OTP expired",
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "An error occurred while verifying email",
      error: error.message,
    });
  }
};

// Request new Otp
export const requestNewOTP = async (req: Request, res: Response) => {
  const { email } = req.body;

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    // These endpoints are for admin accounts only; customers use /api/user.
    if (!user || user.role !== Role.ADMIN) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const { newOtp, otpExpiration } = generateOtp();

    await prisma.user.update({
      where: { id: user.id },
      data: { otp: newOtp, otpExpiration },
    });

    const subject = "New OTP for Email Verification";
    const text = `Your new OTP for email verification is: ${newOtp}`;
    const html = renderOtpEmailTemplate({
      title: "Your new admin verification code",
      summary: "A fresh verification code was requested for your enewa_collection admin account.",
      otp: newOtp,
      action: {
        label: "Continue verification",
        url: process.env.FRONTEND_URL || "http://localhost:5173",
      },
    });
    await sendEmail(user.email, subject, text, html);

    return res.status(200).json({
      success: true,
      message: "A new OTP has been generated and sent to your email.",
    });
  } catch (error: any) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while requesting a new OTP",
      error: error.message,
    });
  }
};

// POST /api/admin/auth/refresh: rotates the admin refresh cookie, returns a new access token
export const refreshToken = refreshSession("admin");

// POST /api/admin/auth/signout: ends this admin session (its refresh-token family)
export const adminSignout = signOutSession("admin");

// POST /api/admin/auth/reauth: confirms the admin's password. This session then counts as
// confirmed for 5 minutes (server time) for sensitive actions; reauthUntil says until when.
export const adminReauth = async (req: Request, res: Response) => {
  try {
    const { password } = req.body ?? {};
    if (!req.user?.id || !req.user.sid) {
      return res.status(401).json({ success: false, message: "Please sign in again" });
    }
    if (typeof password !== "string" || !password) {
      return res.status(400).json({ success: false, message: "Password is required" });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, role: true, password: true, failedLoginCount: true, loginLockedUntil: true },
    });
    if (user && isLoginLocked(user)) {
      return res.status(429).json(loginLockedBody);
    }
    const isMatch = user ? await comparePasswords(password, user.password) : false;
    if (!user || user.role !== Role.ADMIN || !isMatch) {
      // Wrong passwords here count toward the same lockout as sign-in, so a stolen session can't guess the password.
      if (user && !isMatch) {
        await recordFailedLogin(user.id);
      }
      return res.status(401).json({ success: false, message: "Incorrect password" });
    }
    await clearFailedLogins(user);
    await markPasswordConfirmed(user.id, req.user.sid);

    const reauthUntil = await passwordConfirmedUntil(user.id, req.user.sid);
    if (!reauthUntil) {
      // The session was signed out or revoked meanwhile.
      return res.status(401).json({ success: false, message: "Please sign in again" });
    }
    return res.status(200).json({ success: true, reauthUntil });
  } catch (error: any) {
    console.error("Admin reauth error:", error?.message);
    return res.status(500).json({ success: false, message: "An error occurred confirming your password" });
  }
};

export const adminController = {
  AdminLogin,
  AdminSignUP,
  verifyEmail,
  requestNewOTP,
  refreshToken,
  adminSignout,
  adminReauth,
  startTwoFactorSetup,
  confirmTwoFactorSetup,
  verifyTwoFactor,
  getTwoFactorStatus,
  regenerateRecoveryCodes,
};
