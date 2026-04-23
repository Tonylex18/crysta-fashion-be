import { Request, Response } from "express";
import validator from "validator";
import { generateOtp } from "../../utils/otpGenerate/otp.generate";
import { hashPassword } from "../../utils/password.util.spec";
import jwt from "jsonwebtoken";
import { Role } from "../../shared/enums/user-role.enum";
import sendEmail from "../../utils/sendMail/nodeMailer";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import { prisma } from "../../utils/prisma";
import type { Prisma } from "../../generated/prisma/client";
import { renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import { subscribeEmailToNewsletter } from "../notifications/automation.service";

const normalizeDeliveryField = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const splitAccountName = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const firstName = parts.shift() ?? "";
  const lastName = parts.join(" ");

  return {
    firstName: firstName || name.trim(),
    lastName,
  };
};

const resolveDeliveryIdentity = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      email: true,
    },
  });

  if (!user) {
    return {
      error: "User not found",
    };
  }

  const fullName = normalizeDeliveryField(user.name);
  const email = normalizeDeliveryField(user.email);

  if (!fullName) {
    return {
      error: "Please update your account name before saving delivery information",
    };
  }

  if (!email) {
    return {
      error: "Please update your account email before saving delivery information",
    };
  }

  const { firstName, lastName } = splitAccountName(fullName);

  return {
    firstName,
    lastName,
    email,
  };
};

const resolveSeededLocation = async (stateInput: unknown, cityInput: unknown) => {
  const stateName = normalizeDeliveryField(stateInput);
  const cityName = normalizeDeliveryField(cityInput);

  if (!stateName || !cityName) {
    return {
      error: "State and city are required",
    };
  }

  const stateRow = await prisma.state.findFirst({
    where: {
      name: {
        equals: stateName,
        mode: "insensitive",
      },
    },
  });

  if (!stateRow) {
    return {
      error: "Please select a valid state",
    };
  }

  const cityRow = await prisma.city.findFirst({
    where: {
      stateId: stateRow.id,
      name: {
        equals: cityName,
        mode: "insensitive",
      },
    },
  });

  if (!cityRow) {
    return {
      error: "Please select a valid city for the selected state",
    };
  }

  return {
    state: stateRow.name,
    city: cityRow.name,
  };
};

// Login a user
export const UserLogin = async (req: Request, res: Response) => {
  const { email, password } = req.body;

  try {
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Please provide all data",
      });
    }

    const user = await prisma.user.findUnique({
      where: { email },
    });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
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
      role: (user.role as Role) || Role.USER,
      email: user.email,
    };

    const accessToken = jwt.sign(tokenPayload, jwtSecret, { expiresIn: "7d" });

    const tokenOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict" as const,
    };

    const { password: _password, passwordHash: _passwordHash, otp, otpExpiration, ...safeUser } = user;

    return res.status(200).cookie("accessToken", accessToken, tokenOptions).json({
      success: true,
      message: "Login successful",
      accessToken,
      user: safeUser,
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

// User Sign Up
export const UserSignUP = async (req: Request, res: Response) => {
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
        role: Role.USER,
      },
    });

    await subscribeEmailToNewsletter({
      email: newUser.email,
      userId: newUser.id,
      source: "account_signup",
    });

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error("JWT secret is not set in environment variables");
    }

    const tokenPayload = {
      id: newUser.id,
      role: (newUser.role as Role) || Role.USER,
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
      title: "Verify your email",
      summary: "Use this one-time code to confirm your account and continue setting up your Crysta profile.",
      otp,
      action: {
        label: "Open Crysta",
        url: process.env.FRONTEND_URL || "http://localhost:5173",
      },
    });
    await sendEmail(email, subject, text, html);

    const { password: _password, passwordHash: _passwordHash, ...safeUser } = newUser;

    console.log("New user token:", otp);

    return res.status(201).json({ 
      success: true,
      message: "Registration successful. Please verify your email with the OTP sent to your email.",
      otp,
      accessToken,
      user: safeUser,
    });
    
  } catch (error) {
    console.error("Signup error:", error);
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
      data: {
        otp: newOtp,
        otpExpiration,
      },
    });

    const subject = "New OTP for Email Verification";
    const text = `Your new OTP for email verification is: ${newOtp}`;
    const html = renderOtpEmailTemplate({
      title: "Your new verification code",
      summary: "A fresh verification code was requested for your Crysta account.",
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

// Get all Users
export const getAllUsers = async (_req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isEmailVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (users.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No user found",
      });
    }

    return res.status(200).json({
      success: true,
      data: users,
    });
  } catch (error: any) {
    console.error("Error fetching user:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching user",
      error: error.message,
    });
  }
};

// Get a single user
export const getaUser = async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isEmailVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: user,
    });
  } catch (error: any) {
    console.error("Error fetching user:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching the user",
      error: error.message,
    });
  }
};

// Get user profile
export const getUserProfile = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isEmailVerified: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      user,
    });
  } catch (error: any) {
    console.error("Get profile error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred getting user profile",
      error: error.message,
    });
  }
};

export const updateUserPassword = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const { currentPassword, newPassword } = req.body;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Current password and new password are required",
      });
    }

    if (String(newPassword).length < 8) {
      return res.status(400).json({
        success: false,
        message: "New password must be at least 8 characters long",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const passwordMatches = await comparePasswords(String(currentPassword), user.password);
    if (!passwordMatches) {
      return res.status(400).json({
        success: false,
        message: "Current password is incorrect",
      });
    }

    const sameAsCurrent = await comparePasswords(String(newPassword), user.password);
    if (sameAsCurrent) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from your current password",
      });
    }

    const hashedPassword = hashPassword(String(newPassword));

    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hashedPassword,
        passwordHash: hashedPassword,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Password updated successfully",
    });
  } catch (error: any) {
    console.error("Update password error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while updating password",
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

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const tokenPayload = {
      id: user.id,
      role: (user.role as Role) || Role.USER,
      email: user.email,
    };

    const accessToken = jwt.sign(tokenPayload, jwtSecret, { expiresIn: "7d" });

    return res.status(200).json({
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

// Delivery Information
export const addDeliveryInformation = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const { address, state, cityTown, zipCode, mobile } = req.body;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!address || !state || !cityTown || !zipCode || !mobile) {
      return res.status(400).json({
        success: false,
        message: "Please provide all required fields",
      });
    }

    const identity = await resolveDeliveryIdentity(userId);
    if ("error" in identity) {
      return res.status(400).json({
        success: false,
        message: identity.error,
      });
    }

    const location = await resolveSeededLocation(state, cityTown);
    if ("error" in location) {
      return res.status(400).json({
        success: false,
        message: location.error,
      });
    }

    if (!validator.isMobilePhone(mobile, "any")) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid mobile number",
      });
    }

    if (zipCode.length < 3) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid zip code",
      });
    }

    const existingInfo = await prisma.deliveryInformation.findUnique({
      where: { userId },
    });

    if (existingInfo) {
      const updated = await prisma.deliveryInformation.update({
        where: { userId },
        data: {
          firstName: identity.firstName,
          lastName: identity.lastName,
          address,
          state: location.state,
          cityTown: location.city,
          zipCode,
          mobile,
          email: identity.email,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Delivery information updated successfully",
        data: updated,
      });
    }

    const newDeliveryInfo = await prisma.deliveryInformation.create({
      data: {
        userId,
        firstName: identity.firstName,
        lastName: identity.lastName,
        address,
        state: location.state,
        cityTown: location.city,
        zipCode,
        mobile,
        email: identity.email,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Delivery information saved successfully",
      data: newDeliveryInfo,
    });
  } catch (error: any) {
    console.error("Add delivery information error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while saving delivery information",
      error: error.message,
    });
  }
};

// Get delivery details
export const getDeliveryInformation = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const deliveryInfo = await prisma.deliveryInformation.findUnique({
      where: { userId },
    });

    if (!deliveryInfo) {
      return res.status(404).json({
        success: false,
        message: "No delivery information found",
      });
    }

    return res.status(200).json({
      success: true,
      data: deliveryInfo,
    });
  } catch (error: any) {
    console.error("Get delivery information error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching delivery information",
      error: error.message,
    });
  }
};

// Update delivery information
export const updateDeliveryInformation = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const { address, state, cityTown, zipCode, mobile } = req.body;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const identity = await resolveDeliveryIdentity(userId);
    if ("error" in identity) {
      return res.status(400).json({
        success: false,
        message: identity.error,
      });
    }

    if (mobile && !validator.isMobilePhone(mobile, "any")) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid mobile number",
      });
    }

    const deliveryInfo = await prisma.deliveryInformation.findUnique({
      where: { userId },
    });

    if (!deliveryInfo) {
      return res.status(404).json({
        success: false,
        message: "No delivery information found",
      });
    }

    let nextState = deliveryInfo.state ?? null;
    let nextCityTown = deliveryInfo.cityTown;
    if (state !== undefined || cityTown !== undefined) {
      const location = await resolveSeededLocation(state ?? deliveryInfo.state, cityTown ?? deliveryInfo.cityTown);
      if ("error" in location) {
        return res.status(400).json({
          success: false,
          message: location.error,
        });
      }
      nextState = location.state;
      nextCityTown = location.city;
    }

    const updated = await prisma.deliveryInformation.update({
      where: { userId },
      data: {
        firstName: identity.firstName,
        lastName: identity.lastName,
        address: address ?? deliveryInfo.address,
        state: nextState,
        cityTown: nextCityTown,
        zipCode: zipCode ?? deliveryInfo.zipCode,
        mobile: mobile ?? deliveryInfo.mobile,
        email: identity.email,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Delivery information updated successfully",
      data: updated,
    });
  } catch (error: any) {
    console.error("Update delivery information error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while updating delivery information",
      error: error.message,
    });
  }
};

// Saved Addresses (Checkout)
export const getSavedAddresses = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const addresses = await prisma.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });

    return res.status(200).json({ addresses });
  } catch (error: any) {
    return res.status(500).json({
      message: error.message || "Failed to fetch addresses",
    });
  }
};

export const saveAddress = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const { state, city, street, landmark, phone, set_default } = req.body;

    if (!state || !city || !street || !phone) {
      return res.status(400).json({ message: "State, city, street and phone are required" });
    }

    const phoneRegex = /^\+?\d{7,15}$/;
    if (!phoneRegex.test(String(phone))) {
      return res.status(400).json({ message: "Invalid phone number" });
    }

    const normalizedLandmark = landmark || null;

    const existing = await prisma.address.findFirst({
      where: {
        userId,
        state,
        city,
        street,
        phone,
        landmark: normalizedLandmark,
      },
    });

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (set_default) {
        await tx.address.updateMany({
          where: { userId },
          data: { isDefault: false },
        });
      }

      if (existing) {
        await tx.address.update({
          where: { id: existing.id },
          data: {
            state,
            city,
            street,
            landmark: normalizedLandmark,
            phone,
            isDefault: set_default ? true : existing.isDefault,
          },
        });
      } else {
        await tx.address.create({
          data: {
            userId,
            state,
            city,
            street,
            landmark: normalizedLandmark,
            phone,
            isDefault: Boolean(set_default),
          },
        });
      }
    });

    const addresses = await prisma.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });

    return res.status(200).json({ addresses });
  } catch (error: any) {
    return res.status(500).json({
      message: error.message || "Failed to save address",
    });
  }
};

export const userController = {
  UserSignUP,
  verifyEmail,
  requestNewOTP,
  getAllUsers,
  getaUser,
  UserLogin,
  getUserProfile,
  updateUserPassword,
  refreshToken,
  addDeliveryInformation,
  getDeliveryInformation,
  updateDeliveryInformation,
  getSavedAddresses,
  saveAddress,
};
