import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";

/**
 * Step-up authentication for sensitive admin actions.
 *
 * POST /api/admin/auth/reauth checks the admin's password and returns a short-lived grant.
 * The grant is bound to the admin and to the session (`sid`) it was issued in, and is sent
 * back as the `X-Reauth-Token` header (never a cookie), so it can't be used by another
 * session or replayed via CSRF.
 */

export const REAUTH_TTL_SECONDS = 5 * 60;
export const REAUTH_HEADER = "x-reauth-token";
export const REAUTH_REQUIRED_CODE = "REAUTH_REQUIRED";
const REAUTH_AUDIENCE = "crysta-admin-reauth";

const getSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return secret;
};

export const signReauthGrant = (userId: string, sessionId: string) =>
  jwt.sign({ typ: "reauth", sid: sessionId }, getSecret(), {
    subject: userId,
    audience: REAUTH_AUDIENCE,
    expiresIn: REAUTH_TTL_SECONDS,
  });

const reauthRequired = (res: Response) =>
  res.status(403).json({
    success: false,
    code: REAUTH_REQUIRED_CODE,
    message: "Please confirm your password to continue.",
  });

/** Must run after `authenticate` (and the admin role check). */
export const requireReauth = (req: Request, res: Response, next: NextFunction) => {
  const grant = req.get(REAUTH_HEADER);
  if (!grant || !req.user?.id || !req.user.sid) {
    return reauthRequired(res);
  }
  try {
    const payload = jwt.verify(grant, getSecret(), { audience: REAUTH_AUDIENCE }) as JwtPayload;
    if (payload.typ !== "reauth" || payload.sub !== req.user.id || payload.sid !== req.user.sid) {
      return reauthRequired(res);
    }
    return next();
  } catch {
    return reauthRequired(res);
  }
};

/**
 * For routes shared by customers and admins (e.g. orders): a customer reading their own data
 * goes straight through, while an admin reading other people's data needs a re-auth grant.
 * Must run after authentication.
 */
export const requireReauthForAdmins = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role === "ADMIN") {
    return requireReauth(req, res, next);
  }
  return next();
};
