import { NextFunction, Request, Response } from "express";
import { passwordConfirmedUntil, REAUTH_WINDOW_SECONDS } from "../../utils/auth-session";

/**
 * Step-up authentication for sensitive admin actions.
 *
 * An action is allowed if this session (the `sid` in the access token) was password-confirmed
 * in the last 5 minutes: by signing in with password and two-step code, or by
 * POST /api/admin/auth/reauth. The time is kept on the session in the database and measured on
 * the server, so it survives a page reload but can't be extended by the client, and another
 * session's confirmation doesn't count. Otherwise the answer is 403 REAUTH_REQUIRED and the
 * admin app asks for the password.
 */

export const REAUTH_TTL_SECONDS = REAUTH_WINDOW_SECONDS;
export const REAUTH_REQUIRED_CODE = "REAUTH_REQUIRED";

const reauthRequired = (res: Response) =>
  res.status(403).json({
    success: false,
    code: REAUTH_REQUIRED_CODE,
    message: "Please confirm your password to continue.",
  });

/** Must run after `authenticate` (and the admin role check). */
export const requireReauth = async (req: Request, res: Response, next: NextFunction) => {
  if (!req.user?.id || !req.user.sid) {
    return reauthRequired(res);
  }
  try {
    return (await passwordConfirmedUntil(req.user.id, req.user.sid)) ? next() : reauthRequired(res);
  } catch (error: any) {
    console.error("Re-auth check error:", error?.message);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

/**
 * For routes shared by customers and admins (e.g. orders): a customer reading their own data
 * goes straight through, while an admin reading other people's data needs a recent password check.
 * Must run after authentication.
 */
export const requireReauthForAdmins = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role === "ADMIN") {
    return requireReauth(req, res, next);
  }
  return next();
};
