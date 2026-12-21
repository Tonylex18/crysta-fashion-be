import { Request, Response } from "express";
import validator from "validator";
import { generateOtp } from "../../utils/otpGenerate/otp.generate";
import { hashPassword } from "../../utils/password.util";
import { Role } from "../../shared/enums/user-role.enum";
import sendEmail from "../../utils/sendMail/nodeMailer";
import comparePasswords from "../../utils/compare-password/compare-password.handler";
import { prisma } from "../../utils/prisma";
import { clearFailedLogins, isLoginLocked, loginLockedBody, recordFailedLogin } from "../../utils/login-guard";
import { issueSession, refreshSession, revokeSessions, signOutSession } from "../../utils/auth-session";
import { EMAIL_NOT_VERIFIED_CODE, emailNotVerifiedBody } from "../../shared/middleware/require-verified-email";
import type { Prisma } from "../../generated/prisma/client";
import { renderOtpEmailTemplate } from "../../utils/sendMail/templates";
import { subscribeEmailToNewsletter } from "../notifications/automation.service";
import { EMPTY_ORDER_STATS, getCustomerOrderStats } from "./customer-stats";
import { INVALID_PHONE_MESSAGE, normalizeNigerianPhone } from "../../utils/phone";
import { phoneVerificationEnabled } from "../../config/features";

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

    if (isLoginLocked(user)) {
      return res.status(429).json(loginLockedBody);
    }

    const isPasswordMatch = await comparePasswords(password, user.password);
    if (!isPasswordMatch) {
      await recordFailedLogin(user.id);
      return res.status(401).json({
        success: false,
        message: "Invalid credentials",
      });
    }
    await clearFailedLogins(user);

    // Checked after the password so only the account owner learns it is unverified. The right password
    // proves ownership, so a fresh code is sent here (no captcha needed), unless the last one is still valid.
    if (!user.isEmailVerified) {
      const hasValidCode = !!user.otpExpiration && user.otpExpiration.getTime() > Date.now();
      let otpSent = false;
      if (!hasValidCode) {
        try {
          await sendNewVerificationCode(user);
          otpSent = true;
        } catch (error: any) {
          console.error("Could not send verification code at login:", error?.message);
        }
      }
      return res.status(403).json({ ...emailNotVerifiedBody(user.email), otpSent });
    }

    const session = await issueSession(res, user, "user");

    const {
      password: _password,
      passwordHash: _passwordHash,
      otp,
      otpExpiration,
      tokenVersion,
      failedLoginCount: _failedLoginCount,
      loginLockedUntil: _loginLockedUntil,
      ...safeUser
    } = user;

    return res.status(200).json({
      success: true,
      message: "Login successful",
      ...session,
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

    // Optional. Stored unverified; when phone verification is on, the customer confirms it by SMS
    // after signing in. If given, it must be a valid Nigerian mobile number.
    const rawPhone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    const phone = rawPhone ? normalizeNigerianPhone(rawPhone) : null;
    if (rawPhone && !phone) {
      return res.status(400).json({
        success: false,
        message: INVALID_PHONE_MESSAGE,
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
        phone,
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

    // No session yet: the account can't sign in, shop or check out until the email OTP
    // is verified. POST /api/user/verify-user-mail issues the session.
    const subject = "Email Verification OTP";
    const text = `Your OTP for email verification is: ${otp}`;
    const html = renderOtpEmailTemplate({
      title: "Verify your email",
      summary: "Use this one-time code to confirm your account and continue setting up your enewa_collection profile.",
      otp,
      action: {
        label: "Open enewa_collection",
        url: process.env.FRONTEND_URL || "http://localhost:5173",
      },
    });
    await sendEmail(email, subject, text, html);

    const {
      password: _password,
      passwordHash: _passwordHash,
      otp: _otp,
      otpExpiration: _otpExpiration,
      tokenVersion: _tokenVersion,
      failedLoginCount: _failedLoginCount,
      loginLockedUntil: _loginLockedUntil,
      ...safeUser
    } = newUser;

    return res.status(201).json({
      success: true,
      code: EMAIL_NOT_VERIFIED_CODE,
      requiresVerification: true,
      message: "Registration successful. Please verify your email with the OTP sent to your email.",
      email: safeUser.email,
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
      const verifiedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          isEmailVerified: true,
          otp: null,
          otpExpiration: null,
        },
      });

      // Verification is what signs a new customer in.
      const session = await issueSession(res, verifiedUser, "user");
      const {
        password: _password,
        passwordHash: _passwordHash,
        otp: _otp,
        otpExpiration: _otpExpiration,
        tokenVersion: _tokenVersion,
        failedLoginCount: _failedLoginCount,
        loginLockedUntil: _loginLockedUntil,
        ...safeUser
      } = verifiedUser;

      return res.status(200).json({
        success: true,
        message: "Email verified successfully!",
        ...session,
        user: safeUser,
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

// Stores a fresh one-time code for the user and emails it.
const sendNewVerificationCode = async (user: { id: string; email: string }) => {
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
    summary: "A fresh verification code was requested for your enewa_collection account.",
    otp: newOtp,
    action: {
      label: "Continue verification",
      url: process.env.FRONTEND_URL || "http://localhost:5173",
    },
  });

  await sendEmail(user.email, subject, text, html);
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

    await sendNewVerificationCode(user);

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

// Get all Users
export const getAllUsers = async (_req: Request, res: Response) => {
  try {
    // Customers only: admin accounts are not shoppers and stay off the Customers page.
    const users = await prisma.user.findMany({
      where: { role: "USER" },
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

    // Order count, total spent and average order value (kobo) for every listed user, in one query.
    const stats = await getCustomerOrderStats(users.map((user) => user.id));

    return res.status(200).json({
      success: true,
      data: users.map((user) => ({ ...user, ...(stats.get(user.id) ?? EMPTY_ORDER_STATS) })),
    });
  } catch (error: any) {
    console.error("Error fetching user:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching user",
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

    const stats = await getCustomerOrderStats([user.id]);

    return res.status(200).json({
      success: true,
      data: { ...user, ...(stats.get(user.id) ?? EMPTY_ORDER_STATS) },
    });
  } catch (error: any) {
    console.error("Error fetching user:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching the user",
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
        phoneVerifiedAt: true,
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

    const { phoneVerifiedAt, ...profile } = user;
    return res.status(200).json({
      success: true,
      // phoneVerified and phoneVerificationEnabled drive the storefront's "Verify your phone number"
      // banner, which shows only while phone verification is switched on.
      user: { ...profile, phoneVerified: Boolean(phoneVerifiedAt), phoneVerificationEnabled: phoneVerificationEnabled() },
    });
  } catch (error: any) {
    console.error("Get profile error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred getting user profile",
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

    // A password change signs out every device, then starts a fresh session for this one.
    await revokeSessions(userId);
    const session = await issueSession(res, user, "user");

    return res.status(200).json({
      success: true,
      message: "Password updated successfully",
      ...session,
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

// POST /api/user/auth/refresh: rotates the refresh cookie and returns a new access token
export const refreshToken = refreshSession("user");

// POST /api/user/auth/signout: ends this session (its refresh-token family) and clears the cookie
export const userSignout = signOutSession("user");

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

    // Having no saved delivery details yet is a normal state, not an error.
    if (!deliveryInfo) {
      return res.status(200).json({
        success: true,
        data: null,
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
  userSignout,
  addDeliveryInformation,
  getDeliveryInformation,
  updateDeliveryInformation,
  getSavedAddresses,
  saveAddress,
};
