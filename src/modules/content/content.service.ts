import type { Request } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { prisma } from "../../utils/prisma";

// ---- Preview tokens --------------------------------------------------------------------------
// An admin asks for a short-lived token and opens the storefront with it; the storefront sends
// it back as the X-Content-Preview header to see drafts. The token is bound to the admin and to
// the session it was issued in: it stops working when it expires, when that session signs out
// or is revoked, or when the account is no longer an admin.

export const PREVIEW_TTL_SECONDS = 10 * 60;
export const PREVIEW_HEADER = "x-content-preview";
const PREVIEW_AUDIENCE = "crysta-content-preview";

const getSecret = () => {
	const secret = process.env.JWT_SECRET;
	if (!secret) throw new Error("JWT_SECRET is not configured");
	return secret;
};

export const signPreviewToken = (userId: string, sessionId: string) =>
	jwt.sign({ typ: "content-preview", sid: sessionId }, getSecret(), {
		subject: userId,
		audience: PREVIEW_AUDIENCE,
		expiresIn: PREVIEW_TTL_SECONDS,
	});

/** True only for a valid token whose admin and session are still active. Never throws. */
export const isValidPreviewToken = async (token: string | undefined) => {
	if (!token || token.length > 2000) return false;
	try {
		const payload = jwt.verify(token, getSecret(), { audience: PREVIEW_AUDIENCE }) as JwtPayload;
		if (payload.typ !== "content-preview" || typeof payload.sub !== "string" || typeof payload.sid !== "string") {
			return false;
		}
		const [user, session] = await Promise.all([
			prisma.user.findUnique({ where: { id: payload.sub }, select: { role: true } }),
			prisma.refreshToken.findFirst({
				where: { userId: payload.sub, familyId: payload.sid, revokedAt: null, expiresAt: { gt: new Date() } },
				select: { id: true },
			}),
		]);
		return user?.role === "ADMIN" && Boolean(session);
	} catch {
		return false;
	}
};

/** Whether this request asks for drafts with a valid preview token. */
export const wantsPreview = (req: Request) => {
	const token = req.get(PREVIEW_HEADER);
	return token ? isValidPreviewToken(token) : Promise.resolve(false);
};

// ---- Public cache ----------------------------------------------------------------------------
// Published content is cached in memory for a short time and cleared on every admin change.
// With several server instances, the others catch up within PUBLIC_CACHE_SECONDS.

export const PUBLIC_CACHE_SECONDS = 60;
const MAX_CACHE_ENTRIES = 500;
const cache = new Map<string, { expiresAt: number; value: unknown }>();

export const cached = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
	const hit = cache.get(key);
	if (hit && hit.expiresAt > Date.now()) return hit.value as T;
	const value = await load();
	// Page lookups are keyed by slug, so cap the size: unknown slugs mustn't grow it forever.
	if (cache.size >= MAX_CACHE_ENTRIES) {
		for (const [entryKey, entry] of cache) if (entry.expiresAt <= Date.now()) cache.delete(entryKey);
		if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
	}
	cache.set(key, { expiresAt: Date.now() + PUBLIC_CACHE_SECONDS * 1000, value });
	return value;
};

export const clearContentCache = () => cache.clear();

// ---- Audit log -------------------------------------------------------------------------------

/** id is null for the seed script. */
type Actor = { id: string | null; email: string };

/** Fields whose values differ, as { field: { before, after } }. */
export const changedFields = (before: Record<string, unknown> | null, after: Record<string, unknown>) => {
	const changes: Record<string, { before: unknown; after: unknown }> = {};
	for (const [field, value] of Object.entries(after)) {
		const previous = before ? before[field] : undefined;
		if (JSON.stringify(previous) !== JSON.stringify(value)) changes[field] = { before: previous ?? null, after: value };
	}
	return changes;
};

/** Records who changed what. Call it inside the same transaction as the change, so no change goes unrecorded. */
export const audit = (
	db: Pick<typeof prisma, "contentAuditLog">,
	actor: Actor,
	action: string,
	entityType: string,
	entityId: string,
	details?: Record<string, unknown>,
) =>
	db.contentAuditLog.create({
		data: { actorId: actor.id, actorEmail: actor.email, action, entityType, entityId, details: (details ?? undefined) as any },
	});
