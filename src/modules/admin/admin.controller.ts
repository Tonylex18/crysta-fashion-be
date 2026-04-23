import { Request, Response } from "express";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import validator from "validator";
import { generateOtp } from "../../utils/otpGenerate/otp.generate";
import { hashPassword } from "../../utils/password.util.spec";
import { Role } from "../../shared/enums/user-role.enum";
import sendEmail from "../../utils/sendMail/nodeMailer";
import { renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import jwt from "jsonwebtoken";
import { prisma } from "../../utils/prisma";

const sanitizeUser = (user: any) => {
  const { password, passwordHash, otp, otpExpiration, ...safe } = user;
  return safe;
};

// Login a user
export const AdminLogin = async (req: Request, res: Response) => {
  const { email, password } = req.body;

  try {
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Please provide all data",
      });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (user.role !== Role.ADMIN) {
      return res.status(403).json({
        success: false,
        message: "Admin access required",
      });
    }

    if (!user.isEmailVerified) {
      return res.status(403).json({
        success: false,
        message: "Email not verified. Please verify your email to login.",
      });
    }

    const isPasswordMatch = await comparePasswords(password, user.password);
    if (!isPasswordMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials",
      });
    }

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error("JWT secret is not set in environment variables");
    }

    const tokenPayload = {
      id: user.id,
      role: user.role,
      email: user.email,
    };

    const accessToken = jwt.sign(tokenPayload, jwtSecret, { expiresIn: "7d" });

    const tokenOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict" as const,
    };

    return res.status(200).cookie("accessToken", accessToken, tokenOptions).json({
      success: true,
      message: "Login successful",
      accessToken,
      user: sanitizeUser(user),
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

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error("JWT secret is not set in environment variables");
    }

    const tokenPayload = {
      id: newUser.id,
      role: newUser.role,
      email: newUser.email,
    };

    const accessToken = jwt.sign(tokenPayload, jwtSecret, { expiresIn: "7d" });

    res.cookie("accessToken", accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict" as const,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    const subject = "Email Verification OTP";
    const text = `Your OTP for email verification is: ${otp}`;
    const html = renderOtpEmailTemplate({
      title: "Verify your admin email",
      summary: "Use this verification code to confirm your admin account before accessing the Crysta dashboard.",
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
        "Registration successful. Please verify your email with the OTP sent to your email.",
      otp,
      accessToken,
      user: sanitizeUser(newUser),
    });
  } catch (error: any) {
    console.error("Admin signup error:", error);
    return res.status(500).json({
      message: "Server error",
      error,
    });
  }
};

// verify email
export const verifyEmail = async (req: Request, res: Response) => {
  const { email, otp } = req.body;

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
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

    if (!user) {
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
      summary: "A fresh verification code was requested for your Crysta admin account.",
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
      newOtp,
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

// Refresh token
export const refreshToken = async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "No token provided",
      });
    }

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error("JWT secret is not set in environment variables");
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, jwtSecret, { ignoreExpiration: true });
    } catch (_error) {
      return res.status(401).json({
        success: false,
        message: "Invalid token",
      });
    }

    const user = await prisma.user.findUnique({ where: { id: decoded.id } });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const tokenPayload = {
      id: user.id,
      role: user.role,
      email: user.email,
    };

    const accessToken = jwt.sign(tokenPayload, jwtSecret, { expiresIn: "7d" });

    res.status(200).json({
      success: true,
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        created_at: user.createdAt,
      },
    });
  } catch (error: any) {
    console.error("Refresh token error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred refreshing token",
      error: error.message,
    });
  }
};

// Admin signout
export const adminSignout = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({
        success: false,
        message: "Aunthentication required",
      });
    }

    res.cookie("accessToken", "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict" as const,
      expires: new Date(0),
      path: "/",
    });

    return res.status(200).json({
      success: true,
      message: "Signed out successfully",
    });
  } catch (error: any) {
    console.error("Admin signout error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while signing out",
      error: error.message,
    });
  }
};

export const adminController = {
  AdminLogin,
  AdminSignUP,
  verifyEmail,
  requestNewOTP,
  refreshToken,
  adminSignout,
};
