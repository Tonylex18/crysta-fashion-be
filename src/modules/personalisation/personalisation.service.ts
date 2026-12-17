import { ActivityKind } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { UUID } from "../products/product-visibility";

// Account-backed personalisation history. Only kept for shoppers who allowed it
// (User.personalisationConsentAt), at most MAX_ACTIVITY rows per kind and for at most
// HISTORY_DAYS days. Only ids and times are stored.

export const MAX_ACTIVITY = 20;
export const HISTORY_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export const historyCutoff = (now = new Date()) => new Date(now.getTime() - HISTORY_DAYS * DAY_MS);

export const hasConsent = async (userId: string) => {
	const user = await prisma.user.findUnique({ where: { id: userId }, select: { personalisationConsentAt: true } });
	return Boolean(user?.personalisationConsentAt);
};

export type PersonalisationSettings = { consent: boolean; consentedAt: Date | null; withdrawnAt: Date | null };

const SETTINGS_SELECT = { personalisationConsentAt: true, personalisationWithdrawnAt: true } as const;
const toSettings = (user: { personalisationConsentAt: Date | null; personalisationWithdrawnAt: Date | null } | null): PersonalisationSettings => ({
	consent: Boolean(user?.personalisationConsentAt),
	consentedAt: user?.personalisationConsentAt ?? null,
	withdrawnAt: user?.personalisationWithdrawnAt ?? null,
});

/**
 * The account's choice: on, off after a withdrawal (withdrawnAt set), or never asked (both null).
 * The storefront uses withdrawnAt so an older "Allow" on some device can't switch it back on.
 */
export const getSettings = async (userId: string) =>
	toSettings(await prisma.user.findUnique({ where: { id: userId }, select: SETTINGS_SELECT }));

/**
 * On: stamps the consent time (kept if already on) and clears any withdrawal.
 * Off: records the withdrawal and deletes every history row, in one transaction.
 */
export const setConsent = async (userId: string, consent: boolean) => {
	if (consent) {
		const current = await getSettings(userId);
		if (current.consent && !current.withdrawnAt) return current;
		return toSettings(
			await prisma.user.update({
				where: { id: userId },
				data: { personalisationConsentAt: current.consentedAt ?? new Date(), personalisationWithdrawnAt: null },
				select: SETTINGS_SELECT,
			}),
		);
	}
	const [, user] = await prisma.$transaction([
		prisma.shopperActivity.deleteMany({ where: { userId } }),
		prisma.user.update({
			where: { id: userId },
			data: { personalisationConsentAt: null, personalisationWithdrawnAt: new Date() },
			select: SETTINGS_SELECT,
		}),
	]);
	return toSettings(user);
};

// ---- What each kind stores -------------------------------------------------------------

const MAX_TERM_LENGTH = 60;
const EMAIL_LIKE = /\S+@\S+/;
const PHONE_LIKE = /(?:\d[\s().-]*){7,}/;

/**
 * Normalises a search term for history: lower case, single spaces, at most 60 characters.
 * Returns null for anything that might be personal (looks like an email address or holds a
 * phone-length number) or too short to be useful; those are never stored.
 */
export const cleanSearchTerm = (raw: unknown): string | null => {
	if (typeof raw !== "string") return null;
	const term = raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().slice(0, MAX_TERM_LENGTH).trim();
	if (term.length < 2 || EMAIL_LIKE.test(term) || PHONE_LIKE.test(term)) return null;
	return term;
};

const cleanId = (raw: unknown) => {
	const id = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return UUID.test(id) ? id : null;
};

type KindSpec = {
	field: "productId" | "categoryId" | "term";
	/** Reads the entry's key from {id} (products, categories) or {term} (searches). */
	key: (entry: any) => string | null;
	/** Keeps only keys that point at something real (products and categories must exist). */
	known: (keys: string[]) => Promise<Set<string>>;
};

const KINDS: Record<ActivityKind, KindSpec> = {
	[ActivityKind.VIEW]: {
		field: "productId",
		key: (entry) => cleanId(entry?.id),
		known: async (ids) => new Set((await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((p) => p.id)),
	},
	[ActivityKind.CATEGORY]: {
		field: "categoryId",
		key: (entry) => cleanId(entry?.id),
		known: async (ids) => new Set((await prisma.category.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((c) => c.id)),
	},
	[ActivityKind.SEARCH]: {
		field: "term",
		key: (entry) => cleanSearchTerm(entry?.term),
		known: async (terms) => new Set(terms),
	},
};

export type ActivityInput = { key: string; at: Date };

/**
 * Cleans one list from the browser: invalid keys are dropped, a time in the future becomes now,
 * entries older than the history window are dropped, and each key keeps its newest time.
 * Returns null when the list is not an array of at most MAX_ACTIVITY entries.
 */
export const sanitiseEntries = (kind: ActivityKind, raw: unknown, now = new Date()): ActivityInput[] | null => {
	if (!Array.isArray(raw) || raw.length > MAX_ACTIVITY) return null;
	const cutoff = historyCutoff(now).getTime();
	const newest = new Map<string, number>();
	for (const entry of raw) {
		const key = KINDS[kind].key(entry);
		const at = typeof entry?.at === "string" || typeof entry?.at === "number" ? new Date(entry.at).getTime() : NaN;
		if (!key || !Number.isFinite(at)) continue;
		const clamped = Math.min(at, now.getTime());
		if (clamped <= cutoff) continue;
		if (clamped > (newest.get(key) ?? -Infinity)) newest.set(key, clamped);
	}
	return [...newest].map(([key, at]) => ({ key, at: new Date(at) }));
};

/** Reads one entry's key (e.g. the body of a single record call); null if invalid. */
export const entryKey = (kind: ActivityKind, entry: unknown) => KINDS[kind].key(entry);

/**
 * Saves entries of one kind (a newer time wins over a stored one), then keeps only the newest
 * MAX_ACTIVITY inside the window. Keys that point at nothing real are ignored.
 */
export const saveActivity = async (userId: string, kind: ActivityKind, entries: ActivityInput[], now = new Date()) => {
	const { field, known } = KINDS[kind];
	if (entries.length > 0) {
		const real = await known(entries.map((e) => e.key));
		const valid = entries.filter((e) => real.has(e.key));
		if (valid.length > 0) {
			await prisma.$transaction([
				prisma.shopperActivity.createMany({
					data: valid.map((e) => ({ userId, kind, [field]: e.key, occurredAt: e.at })),
					skipDuplicates: true,
				}),
				...valid.map((e) =>
					prisma.shopperActivity.updateMany({
						where: { userId, kind, [field]: e.key, occurredAt: { lt: e.at } },
						data: { occurredAt: e.at },
					}),
				),
			]);
		}
	}
	await trimHistory(userId, kind, now);
};

const trimHistory = async (userId: string, kind: ActivityKind, now: Date) => {
	const surplus = await prisma.shopperActivity.findMany({
		where: { userId, kind },
		orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
		skip: MAX_ACTIVITY,
		select: { id: true },
	});
	await prisma.shopperActivity.deleteMany({
		where: { userId, kind, OR: [{ id: { in: surplus.map((row) => row.id) } }, { occurredAt: { lte: historyCutoff(now) } }] },
	});
};

/** Keys of one kind (product ids, category ids or terms), newest first, inside the window. */
const recentKeys = async (userId: string, kind: ActivityKind, now: Date) => {
	const { field } = KINDS[kind];
	const rows = await prisma.shopperActivity.findMany({
		where: { userId, kind, occurredAt: { gt: historyCutoff(now) }, [field]: { not: null } },
		orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
		take: MAX_ACTIVITY,
		select: { productId: true, categoryId: true, term: true },
	});
	return rows.map((row) => row[field]!);
};

/** Product ids the shopper viewed, newest first, inside the window. Empty without consent. */
export const recentViewIds = async (userId: string, now = new Date()) =>
	(await hasConsent(userId)) ? recentKeys(userId, ActivityKind.VIEW, now) : [];

export type ShopperHistory = { viewedIds: string[]; searchTerms: string[]; categoryIds: string[] };

/** All three lists, newest first. Null without consent (callers then use no personal data at all). */
export const shopperHistory = async (userId: string, now = new Date()): Promise<ShopperHistory | null> => {
	if (!(await hasConsent(userId))) return null;
	const [viewedIds, searchTerms, categoryIds] = await Promise.all([
		recentKeys(userId, ActivityKind.VIEW, now),
		recentKeys(userId, ActivityKind.SEARCH, now),
		recentKeys(userId, ActivityKind.CATEGORY, now),
	]);
	return { viewedIds, searchTerms, categoryIds };
};

export const clearHistory = (userId: string) => prisma.shopperActivity.deleteMany({ where: { userId } });

/**
 * Daily clean-up: removes history older than the window, and any history of a shopper who no
 * longer allows personalisation (in case a row slipped in around a withdrawal). Safe to repeat.
 */
export const purgeExpiredShopperActivity = async (now = new Date()) => {
	const { count } = await prisma.shopperActivity.deleteMany({
		where: { OR: [{ occurredAt: { lte: historyCutoff(now) } }, { user: { personalisationConsentAt: null } }] },
	});
	return count;
};
