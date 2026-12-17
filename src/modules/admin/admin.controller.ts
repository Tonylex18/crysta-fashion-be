import { Request, Response } from "express";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import validator from "validator";
import { generateOtp } from "../../utils/otpGenerate/otp.generate";
import { hashPassword } from "../../utils/password.util";
import { Role } from "../../shared/enums/user-role.enum";
import sendEmail from "../../utils/sendMail/nodeMailer";
import { renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import { prisma } from "../../utils/prisma";
import { issueSessionWithId, refreshSession, signOutSession } from "../../utils/auth-session";
import { REAUTH_TTL_SECONDS, signReauthGrant } from "../../shared/middleware/require-reauth";
import { clearFailedLogins, isLoginLocked, loginLockedBody, recordFailedLogin } from "../../utils/login-guard";

const sanitizeUser = (user: any) => {
  const { password, passwordHash, otp, otpExpiration, tokenVersion, failedLoginCount, loginLockedUntil, ...safe } = user;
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

    const { session, sessionId } = await issueSessionWithId(res, user, "admin");

    return res.status(200).json({
      success: true,
      message: "Login successful",
      ...session,
      user: sanitizeUser(user),
      // The password was just checked, so the admin gets the same 5-minute re-auth grant
      // POST /auth/reauth would give. It is bound to this session and only ever returned
      // here and by /auth/reauth (never by /auth/refresh), so a stolen refresh cookie
      // can't obtain one.
      reauthToken: signReauthGrant(user.id, sessionId),
      reauthExpiresIn: REAUTH_TTL_SECONDS,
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

// POST /api/admin/auth/reauth: confirms the admin's password and returns a short-lived
// grant for sensitive actions, bound to this admin and this session.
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

    return res.status(200).json({
      success: true,
      reauthToken: signReauthGrant(user.id, req.user.sid),
      expiresIn: REAUTH_TTL_SECONDS,
    });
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
};
