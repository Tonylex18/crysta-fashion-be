import { ActivityKind } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";

// Store-wide activity totals (ActivityDailyCount): one counter per Lagos day per product viewed,
// category browsed or cleaned search term. No user, session, device or IP is stored, so the
// totals can't be traced back to a shopper.

/** Totals are kept this long, so a year can be compared with the one before. */
export const COUNT_RETENTION_DAYS = 400;
/** A search term used fewer times than this in the period is left out of the top list: a rare term (a name, say) could point to one shopper. */
export const MIN_SEARCH_COUNT = 3;
export const INSIGHT_PERIODS = [7, 30, 90] as const;
export type InsightPeriod = (typeof INSIGHT_PERIODS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000; // UTC+1 all year (no daylight saving)
const TOP = 10;

/** The Lagos calendar date of `now`, as YYYY-MM-DD. */
export const lagosDate = (now = new Date()) => new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const dateOnly = (date: string) => new Date(`${date}T00:00:00.000Z`);
const addDays = (date: string, days: number) => new Date(dateOnly(date).getTime() + days * DAY_MS).toISOString().slice(0, 10);

/** Adds one to today's counter for this product id, category id or search term. Atomic, so concurrent calls don't lose counts. */
export const countActivity = async (kind: ActivityKind, key: string, now = new Date()) => {
	await prisma.$executeRaw`
		INSERT INTO "ActivityDailyCount" ("day", "kind", "key", "count")
		VALUES (${lagosDate(now)}::date, ${kind}::"ActivityKind", ${key}, 1)
		ON CONFLICT ("day", "kind", "key") DO UPDATE SET "count" = "ActivityDailyCount"."count" + 1`;
};

/** Daily clean-up: removes totals older than the retention period. Safe to repeat. */
export const purgeOldActivityCounts = async (now = new Date()) => {
	const { count } = await prisma.activityDailyCount.deleteMany({
		where: { day: { lt: dateOnly(addDays(lagosDate(now), -COUNT_RETENTION_DAYS)) } },
	});
	return count;
};

type DayTotals = { day: string; views: number; searches: number; categories: number };
const FIELD: Record<ActivityKind, "views" | "searches" | "categories"> = {
	[ActivityKind.VIEW]: "views",
	[ActivityKind.SEARCH]: "searches",
	[ActivityKind.CATEGORY]: "categories",
};

const topKeys = (kind: ActivityKind, from: Date, minimum = 1) =>
	prisma.activityDailyCount.groupBy({
		by: ["key"],
		where: { kind, day: { gte: from } },
		_sum: { count: true },
		having: { count: { _sum: { gte: minimum } } },
		orderBy: [{ _sum: { count: "desc" } }, { key: "asc" }],
		take: TOP,
	});

/**
 * Totals for the last `days` Lagos days (today included): per kind, per day, and the most viewed
 * products, most browsed categories and most used search terms. Aggregate only.
 */
export const getActivityInsights = async (days: InsightPeriod, now = new Date()) => {
	const to = lagosDate(now);
	const fromDate = addDays(to, -(days - 1));
	const from = dateOnly(fromDate);

	const [perDay, products, categories, searches] = await Promise.all([
		prisma.activityDailyCount.groupBy({ by: ["day", "kind"], where: { day: { gte: from } }, _sum: { count: true } }),
		topKeys(ActivityKind.VIEW, from),
		topKeys(ActivityKind.CATEGORY, from),
		topKeys(ActivityKind.SEARCH, from, MIN_SEARCH_COUNT),
	]);

	const daily: DayTotals[] = Array.from({ length: days }, (_, i) => ({ day: addDays(fromDate, i), views: 0, searches: 0, categories: 0 }));
	const byDay = new Map(daily.map((row) => [row.day, row]));
	for (const row of perDay) {
		const entry = byDay.get(row.day.toISOString().slice(0, 10));
		if (entry) entry[FIELD[row.kind]] += row._sum.count ?? 0;
	}
	const totals = daily.reduce(
		(sum, row) => ({ views: sum.views + row.views, searches: sum.searches + row.searches, categories: sum.categories + row.categories }),
		{ views: 0, searches: 0, categories: 0 },
	);

	const [productNames, categoryNames] = await Promise.all([
		prisma.product.findMany({ where: { id: { in: products.map((row) => row.key) } }, select: { id: true, name: true } }),
		prisma.category.findMany({ where: { id: { in: categories.map((row) => row.key) } }, select: { id: true, name: true } }),
	]);
	const named = (rows: typeof products, names: { id: string; name: string }[]) => {
		const byId = new Map(names.map((item) => [item.id, item.name]));
		// A deleted product or category keeps its totals, without a name.
		return rows.map((row) => ({ id: row.key, name: byId.get(row.key) ?? null, count: row._sum.count ?? 0 }));
	};

	return {
		days,
		from: fromDate,
		to,
		totals,
		daily,
		topProducts: named(products, productNames),
		topCategories: named(categories, categoryNames),
		topSearches: searches.map((row) => ({ term: row.key, count: row._sum.count ?? 0 })),
		minSearchCount: MIN_SEARCH_COUNT,
	};
};
