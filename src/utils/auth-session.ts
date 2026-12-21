import crypto from "crypto";
import { CookieOptions, NextFunction, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { prisma } from "./prisma";
import logger from "./logging";
import { Role } from "../shared/enums/user-role.enum";
import { getAllowedOrigins } from "../bootstrap/cors";

/**
 * Session tokens.
 *
 * - Access token: short-lived (15 min) JWT signed with JWT_SECRET. The frontends keep it
 *   in memory only and send it as `Authorization: Bearer <token>`. It carries `sid`, the
 *   id of the session (refresh-token family) it was issued for.
 * - Refresh token: a random opaque value, only ever stored as a SHA-256 hash, and only
 *   ever sent as an httpOnly, Secure, SameSite=Strict cookie scoped to the auth routes
 *   (/api/user/auth or /api/admin/auth). It rotates on every refresh. Tokens from one
 *   sign-in form a family; presenting a token that was already rotated (outside a short
 *   grace window for tabs refreshing at the same time) is treated as theft and revokes
 *   the whole family.
 * - CSRF: the cookie is SameSite=Strict, and every cookie route also checks the request's
 *   Origin (or Referer) against the CORS allow-list (`requireTrustedOrigin`).
 */

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
// A rotated token presented again within this window is a concurrent refresh from
// another tab, not theft: the client is told to retry (it will have the new cookie).
const ROTATION_GRACE_MS = 20 * 1000;
export const REFRESH_RACE_CODE = "REFRESH_RACE";

export type SessionAudience = "user" | "admin";

type SessionUser = {
  id: string;
  email: string;
  role: string;
};

const REFRESH_COOKIE: Record<SessionAudience, { name: string; path: string }> = {
  user: { name: "crysta_rt", path: "/api/user/auth" },
  admin: { name: "crysta_admin_rt", path: "/api/admin/auth" },
};

// Cookies set by older builds; cleared whenever a session is issued or cleared.
const LEGACY_COOKIES: Record<SessionAudience, { name: string; path: string }[]> = {
  user: [{ name: "crysta_refresh", path: "/api/user" }],
  admin: [{ name: "crysta_admin_refresh", path: "/api/admin" }],
};

// Secure everywhere: browsers accept Secure cookies from http://localhost, so dev works too.
// COOKIE_SECURE=false is an escape hatch for local setups that aren't on localhost.
const isSecureCookie = () => process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE !== "false";

const getAccessSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return secret;
};

const refreshCookieOptions = (audience: SessionAudience): CookieOptions => ({
  httpOnly: true,
  secure: isSecureCookie(),
  sameSite: "strict",
  path: REFRESH_COOKIE[audience].path,
});

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

export const signAccessToken = (user: Pick<SessionUser, "id" | "email" | "role">, sessionId: string) =>
  jwt.sign({ id: user.id, email: user.email, role: user.role, sid: sessionId }, getAccessSecret(), {
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });

const setRefreshCookie = (res: Response, audience: SessionAudience, token: string) => {
  for (const legacy of LEGACY_COOKIES[audience]) {
    res.clearCookie(legacy.name, { path: legacy.path });
  }
  res.cookie(REFRESH_COOKIE[audience].name, token, {
    ...refreshCookieOptions(audience),
    maxAge: REFRESH_TOKEN_TTL_SECONDS * 1000,
  });
};

/**
 * Creates a refresh token in the given family (a new family = a new sign-in). passwordConfirmedAt
 * is the session's last password confirmation, carried over on rotation.
 */
const createRefreshToken = async (userId: string, audience: SessionAudience, familyId: string, passwordConfirmedAt: Date | null = null) => {
  const token = crypto.randomBytes(32).toString("base64url");
  await prisma.refreshToken.create({
    data: {
      userId,
      familyId,
      audience,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
      passwordConfirmedAt,
    },
  });
  return token;
};

// --- Password re-check for sensitive admin actions ---------------------------------------
// The time of the last password confirmation is kept on the session (its refresh-token family)
// in the database, so it survives a page reload. Only the server sets it, to its own clock, when
// the password is checked; refreshing, reloading or anything the client sends can't move it.

export const REAUTH_WINDOW_SECONDS = 5 * 60;

/** Records that the password was just confirmed in this session (every live token of it). */
export const markPasswordConfirmed = (userId: string, sessionId: string) =>
  prisma.refreshToken.updateMany({
    where: { userId, familyId: sessionId, revokedAt: null },
    data: { passwordConfirmedAt: new Date() },
  });

/**
 * Until when this session counts as password-confirmed, or null if it doesn't (never confirmed,
 * more than 5 minutes ago, or the session was signed out or revoked). Another session's
 * confirmation never counts.
 */
export const passwordConfirmedUntil = async (userId: string, sessionId: string): Promise<Date | null> => {
  const now = Date.now();
  const { _max } = await prisma.refreshToken.aggregate({
    where: { userId, familyId: sessionId, revokedAt: null, expiresAt: { gt: new Date(now) } },
    _max: { passwordConfirmedAt: true },
  });
  const confirmedAt = _max.passwordConfirmedAt?.getTime();
  if (confirmedAt === undefined) return null;
  const until = Math.min(confirmedAt, now) + REAUTH_WINDOW_SECONDS * 1000;
  return until > now ? new Date(until) : null;
};

/**
 * Starts a new session (sign-in): new refresh-token family, cookie set, access token returned.
 * The refresh token is never returned in the body.
 */
export const issueSession = async (res: Response, user: SessionUser, audience: SessionAudience) =>
  (await issueSessionWithId(res, user, audience)).session;

/**
 * issueSession, plus the new session id (the refresh-token family). With passwordConfirmed, the
 * session starts password-confirmed (an admin sign-in with password and two-step code).
 */
export const issueSessionWithId = async (
  res: Response,
  user: SessionUser,
  audience: SessionAudience,
  { passwordConfirmed = false }: { passwordConfirmed?: boolean } = {},
) => {
  const familyId = crypto.randomUUID();
  const refreshToken = await createRefreshToken(user.id, audience, familyId, passwordConfirmed ? new Date() : null);
  setRefreshCookie(res, audience, refreshToken);

  // Housekeeping: drop this user's long-expired tokens.
  prisma.refreshToken
    .deleteMany({ where: { userId: user.id, expiresAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } })
    .catch(() => undefined);

  return {
    sessionId: familyId,
    session: { accessToken: signAccessToken(user, familyId), expiresIn: ACCESS_TOKEN_TTL_SECONDS },
  };
};

/** Clears the refresh cookie (and cookies older builds set). */
export const clearSession = (res: Response, audience: SessionAudience) => {
  res.clearCookie(REFRESH_COOKIE[audience].name, refreshCookieOptions(audience));
  for (const legacy of LEGACY_COOKIES[audience]) {
    res.clearCookie(legacy.name, { path: legacy.path });
  }
  res.clearCookie("accessToken", { path: "/" });
};

const revokeFamily = (familyId: string) =>
  prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

/** Signs this user out everywhere: revokes every refresh token they hold. */
export const revokeSessions = async (userId: string) => {
  await prisma.$transaction([
    prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    // Kept for compatibility with anything still reading tokenVersion.
    prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } }),
  ]);
};

const readRefreshCookie = (req: Request, audience: SessionAudience): string | undefined => {
  const value = req.cookies?.[REFRESH_COOKIE[audience].name];
  return typeof value === "string" && value ? value : undefined;
};

/**
 * CSRF defence for the cookie routes: the request must come from one of our own origins.
 * Browsers always send Origin on cross-origin and on POST requests; Referer is the fallback.
 */
export const requireTrustedOrigin = (req: Request, res: Response, next: NextFunction) => {
  let origin = req.get("origin");
  if (!origin) {
    const referer = req.get("referer");
    if (referer) {
      try {
        origin = new URL(referer).origin;
      } catch {
        origin = undefined;
      }
    }
  }
  if (!origin || !getAllowedOrigins().includes(origin)) {
    logger.errors.warn(`Blocked cookie request from untrusted origin: ${origin ?? "none"} ${req.method} ${req.path}`);
    return res.status(403).json({ success: false, message: "Request origin not allowed" });
  }
  return next();
};

/** POST /api/{user,admin}/auth/refresh: rotates the refresh cookie and returns a new access token. */
export const refreshSession = (audience: SessionAudience) => async (req: Request, res: Response) => {
  const unauthorized = (message: string) => {
    clearSession(res, audience);
    return res.status(401).json({ success: false, message });
  };

  const token = readRefreshCookie(req, audience);
  if (!token) {
    return unauthorized("No refresh token provided");
  }

  try {
    const record = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(token) } });

    if (!record || record.audience !== audience) {
      return unauthorized("Invalid or expired session. Please sign in again");
    }
    if (record.revokedAt) {
      return unauthorized("Session has been revoked. Please sign in again");
    }
    if (record.rotatedAt) {
      if (Date.now() - record.rotatedAt.getTime() < ROTATION_GRACE_MS) {
        // Another tab just rotated this token; its response set the new cookie.
        return res.status(409).json({ success: false, code: REFRESH_RACE_CODE, message: "Session refreshed elsewhere. Retry." });
      }
      // An old token came back: someone else may hold a copy. Revoke the whole family.
      await revokeFamily(record.familyId);
      logger.errors.warn(`Refresh token reuse detected; revoked session family ${record.familyId} for user ${record.userId}`);
      return unauthorized("Session has been revoked. Please sign in again");
    }
    if (record.expiresAt.getTime() <= Date.now()) {
      return unauthorized("Invalid or expired session. Please sign in again");
    }

    const user = await prisma.user.findUnique({
      where: { id: record.userId },
      select: { id: true, email: true, name: true, role: true, isEmailVerified: true, createdAt: true },
    });

    if (!user) {
      await revokeFamily(record.familyId);
      return unauthorized("Session has been revoked. Please sign in again");
    }
    if (audience === "admin" && user.role !== Role.ADMIN) {
      await revokeFamily(record.familyId);
      return unauthorized("Admin access required");
    }
    if (!user.isEmailVerified) {
      return unauthorized("Please verify your email to continue");
    }

    // Rotate. The conditional update makes this atomic: of two concurrent requests with
    // the same token, only one wins; the other gets the retry response above next time.
    const claimed = await prisma.refreshToken.updateMany({
      where: { id: record.id, rotatedAt: null, revokedAt: null },
      data: { rotatedAt: new Date() },
    });
    if (claimed.count === 0) {
      return res.status(409).json({ success: false, code: REFRESH_RACE_CODE, message: "Session refreshed elsewhere. Retry." });
    }

    const nextToken = await createRefreshToken(user.id, audience, record.familyId, record.passwordConfirmedAt);
    setRefreshCookie(res, audience, nextToken);

    return res.status(200).json({
      success: true,
      accessToken: signAccessToken(user, record.familyId),
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        created_at: user.createdAt,
      },
    });
  } catch (error: any) {
    logger.errors.error(`Refresh token error: ${error?.message}`);
    return res.status(500).json({ success: false, message: "An error occurred refreshing the session" });
  }
};

/** POST /api/{user,admin}/auth/signout: revokes this session's family and clears the cookie. */
export const signOutSession = (audience: SessionAudience) => async (req: Request, res: Response) => {
  try {
    const token = readRefreshCookie(req, audience);
    if (token) {
      const record = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(token) } });
      if (record && record.audience === audience) {
        await revokeFamily(record.familyId);
      }
    }
    clearSession(res, audience);
    return res.status(200).json({ success: true, message: "Signed out successfully" });
  } catch (error: any) {
    logger.errors.error(`Signout error: ${error?.message}`);
    clearSession(res, audience);
    return res.status(500).json({ success: false, message: "An error occurred while signing out" });
  }
};
