import { CookieOptions, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import { prisma } from "./prisma";
import { Role } from "../shared/enums/user-role.enum";

/**
 * Session tokens.
 *
 * - Access token: short-lived (15 min), signed with JWT_SECRET, sent by the
 *   frontends as `Authorization: Bearer <token>`.
 * - Refresh token: 7 days, signed with JWT_REFRESH_SECRET, carries the user's
 *   tokenVersion. Bumping tokenVersion (sign-out, password change) revokes every
 *   refresh token issued before it. Refresh tokens rotate on every refresh.
 *
 * The refresh token is set as an httpOnly cookie scoped to /api/user or /api/admin
 * (so a customer and an admin session in the same browser never collide), and is
 * also returned in the JSON body for clients where cross-site cookies are blocked.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export type SessionAudience = "user" | "admin";

type SessionUser = {
  id: string;
  email: string;
  role: string;
  tokenVersion: number;
};

const REFRESH_COOKIE: Record<SessionAudience, { name: string; path: string }> = {
  user: { name: "crysta_refresh", path: "/api/user" },
  admin: { name: "crysta_admin_refresh", path: "/api/admin" },
};

const isProduction = () => process.env.NODE_ENV === "production";

const getAccessSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return secret;
};

const getRefreshSecret = () => {
  const secret = process.env.JWT_REFRESH_SECRET;
  if (!secret) throw new Error("JWT_REFRESH_SECRET is not configured");
  if (secret === process.env.JWT_SECRET) {
    throw new Error("JWT_REFRESH_SECRET must be different from JWT_SECRET");
  }
  return secret;
};

const refreshCookieOptions = (audience: SessionAudience): CookieOptions => ({
  httpOnly: true,
  secure: isProduction(),
  // The frontends and the API live on different sites in production, so the
  // cookie must be SameSite=None (which requires Secure) to be sent at all.
  sameSite: isProduction() ? "none" : "lax",
  path: REFRESH_COOKIE[audience].path,
});

export const signAccessToken = (user: Pick<SessionUser, "id" | "email" | "role">) =>
  jwt.sign({ id: user.id, email: user.email, role: user.role }, getAccessSecret(), {
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });

const signRefreshToken = (user: SessionUser, audience: SessionAudience) =>
  jwt.sign({ id: user.id, tv: user.tokenVersion, typ: "refresh" }, getRefreshSecret(), {
    expiresIn: REFRESH_TOKEN_TTL_SECONDS,
    audience,
  });

const verifyRefreshToken = (token: string, audience: SessionAudience) => {
  const decoded = jwt.verify(token, getRefreshSecret(), { audience }) as JwtPayload;
  if (decoded.typ !== "refresh" || typeof decoded.id !== "string" || typeof decoded.tv !== "number") {
    throw new Error("Invalid refresh token");
  }
  return { id: decoded.id, tokenVersion: decoded.tv };
};

/** Signs a fresh access + refresh token pair and sets the refresh cookie. */
export const issueSession = (res: Response, user: SessionUser, audience: SessionAudience) => {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user, audience);

  res.cookie(REFRESH_COOKIE[audience].name, refreshToken, {
    ...refreshCookieOptions(audience),
    maxAge: REFRESH_TOKEN_TTL_SECONDS * 1000,
  });

  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
};

/** Clears the refresh cookie (and the legacy accessToken cookie older builds set). */
export const clearSession = (res: Response, audience: SessionAudience) => {
  res.clearCookie(REFRESH_COOKIE[audience].name, refreshCookieOptions(audience));
  res.clearCookie("accessToken", { path: "/" });
};

/** Invalidates every refresh token issued to this user so far. */
export const revokeSessions = async (userId: string) => {
  await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
  });
};

const readRefreshToken = (req: Request, audience: SessionAudience): string | undefined => {
  const fromCookie = req.cookies?.[REFRESH_COOKIE[audience].name];
  if (typeof fromCookie === "string" && fromCookie) return fromCookie;
  const fromBody = req.body?.refreshToken;
  return typeof fromBody === "string" && fromBody ? fromBody : undefined;
};

/** POST /api/{user,admin}/refresh-token: exchanges a valid refresh token for a new pair. */
export const refreshSession = (audience: SessionAudience) => async (req: Request, res: Response) => {
  const unauthorized = (message: string) => {
    clearSession(res, audience);
    return res.status(401).json({ success: false, message });
  };

  const token = readRefreshToken(req, audience);
  if (!token) {
    return unauthorized("No refresh token provided");
  }

  let payload: { id: string; tokenVersion: number };
  try {
    payload = verifyRefreshToken(token, audience);
  } catch {
    return unauthorized("Invalid or expired refresh token. Please sign in again");
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        tokenVersion: true,
        isEmailVerified: true,
        createdAt: true,
      },
    });

    if (!user || user.tokenVersion !== payload.tokenVersion) {
      return unauthorized("Session has been revoked. Please sign in again");
    }

    if (audience === "admin" && (user.role !== Role.ADMIN || !user.isEmailVerified)) {
      return unauthorized("Admin access required");
    }

    const session = issueSession(res, user, audience);

    return res.status(200).json({
      success: true,
      ...session,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        created_at: user.createdAt,
      },
    });
  } catch (error: any) {
    console.error("Refresh token error:", error?.message);
    return res.status(500).json({ success: false, message: "An error occurred refreshing the session" });
  }
};
