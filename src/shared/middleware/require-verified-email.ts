import { NextFunction, Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { authenticate } from "./authenticate";

export const EMAIL_NOT_VERIFIED_CODE = "EMAIL_NOT_VERIFIED";

export const emailNotVerifiedBody = (email?: string) => ({
  success: false,
  code: EMAIL_NOT_VERIFIED_CODE,
  message: "Please verify your email to continue. Enter the code we sent you, or request a new one.",
  ...(email ? { email } : {}),
});

/**
 * Blocks users whose email isn't verified. Checks the database rather than the token,
 * so sessions issued before verification was enforced are caught too.
 * Must run after `authenticate`.
 */
export const requireVerifiedEmail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ success: false, message: "Please sign in to access this resource" });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { isEmailVerified: true, email: true },
    });

    if (!user) {
      return res.status(401).json({ success: false, message: "Please sign in to access this resource" });
    }

    if (!user.isEmailVerified) {
      return res.status(403).json(emailNotVerifiedBody(user.email));
    }

    return next();
  } catch (error) {
    return next(error);
  }
};

/** `authenticate` followed by `requireVerifiedEmail`, for routes that need a verified account. */
export const authenticateVerified = [authenticate, requireVerifiedEmail];
