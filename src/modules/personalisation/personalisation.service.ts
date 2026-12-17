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

export type ViewInput = { id: string; at: Date };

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

/**
 * Cleans a list of {id, at} from the browser: UUIDs only, a time in the future becomes now,
 * entries older than the history window are dropped, and each product keeps its newest time.
 * Returns null when the list is not an array of at most MAX_ACTIVITY entries.
 */
export const sanitiseViews = (raw: unknown, now = new Date()): ViewInput[] | null => {
	if (!Array.isArray(raw) || raw.length > MAX_ACTIVITY) return null;
	const cutoff = historyCutoff(now).getTime();
	const newest = new Map<string, number>();
	for (const entry of raw) {
		const id = typeof entry?.id === "string" ? entry.id.trim().toLowerCase() : "";
		const at = typeof entry?.at === "string" || typeof entry?.at === "number" ? new Date(entry.at).getTime() : NaN;
		if (!UUID.test(id) || !Number.isFinite(at)) continue;
		const clamped = Math.min(at, now.getTime());
		if (clamped <= cutoff) continue;
		if (clamped > (newest.get(id) ?? -Infinity)) newest.set(id, clamped);
	}
	return [...newest].map(([id, at]) => ({ id, at: new Date(at) }));
};

/**
 * Saves views (newer time wins over a stored one), then keeps only the newest MAX_ACTIVITY
 * views inside the window. Ids of products that don't exist are ignored.
 */
export const saveViews = async (userId: string, views: ViewInput[], now = new Date()) => {
	if (views.length > 0) {
		const existing = await prisma.product.findMany({ where: { id: { in: views.map((v) => v.id) } }, select: { id: true } });
		const known = new Set(existing.map((p) => p.id));
		const valid = views.filter((v) => known.has(v.id));
		if (valid.length > 0) {
			await prisma.$transaction([
				prisma.shopperActivity.createMany({
					data: valid.map((v) => ({ userId, kind: ActivityKind.VIEW, productId: v.id, occurredAt: v.at })),
					skipDuplicates: true,
				}),
				...valid.map((v) =>
					prisma.shopperActivity.updateMany({
						where: { userId, kind: ActivityKind.VIEW, productId: v.id, occurredAt: { lt: v.at } },
						data: { occurredAt: v.at },
					}),
				),
			]);
		}
	}
	await trimHistory(userId, ActivityKind.VIEW, now);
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

/** Product ids the shopper viewed, newest first, inside the window. Empty without consent. */
export const recentViewIds = async (userId: string, now = new Date()) => {
	if (!(await hasConsent(userId))) return [];
	const rows = await prisma.shopperActivity.findMany({
		where: { userId, kind: ActivityKind.VIEW, occurredAt: { gt: historyCutoff(now) }, productId: { not: null } },
		orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
		take: MAX_ACTIVITY,
		select: { productId: true },
	});
	return rows.map((row) => row.productId!);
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
