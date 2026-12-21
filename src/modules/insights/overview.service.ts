import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { lagosDate } from "./activity-insights.service";

// Store overview for the admin dashboard, for a range of Lagos calendar days (both ends included),
// compared with the equal period just before it. Amounts are kobo.
//
// What counts:
// - A sale is a paid order that isn't cancelled. Paid = its payment was taken (SUCCESS, or a refund
//   started/finished/failed after that), as on the customer pages. Unpaid and cancelled orders are
//   left out of revenue, order count and average.
// - Revenue = each sale's grand total (items + delivery - discounts) minus successful refunds.
// - Test orders (paid with Paystack test keys, recorded as domain "test") are left out whenever the
//   server runs with a live Paystack key. With a test key (development) they are the only orders
//   there are, so they're shown, and the response says so (includesTestPayments).
// - Days are Lagos days (UTC+1 all year): an order at 23:30 Lagos time belongs to that day.

export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 30;
export const LOW_STOCK_THRESHOLD = 5;
const LIST_SIZE = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

export const ORDER_STATUSES = ["PENDING_FULFILLMENT", "PROCESSING", "SHIPPED", "DELIVERED", "CANCELLED"] as const;
const PAID = Prisma.sql`('SUCCESS', 'REFUND_PENDING', 'REFUNDED', 'REFUND_FAILED')`;

/** True when the server's Paystack key is a live one: test-mode orders are then left out. */
export const excludesTestPayments = () => (process.env.PAYSTACK_SECRET_KEY ?? "").trim().startsWith("sk_live_");

// --- Dates --------------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isCalendarDate = (value: string) => DATE_RE.test(value) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
const addDays = (date: string, days: number) => new Date(new Date(`${date}T00:00:00.000Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
/** The UTC instant a Lagos day starts. */
const lagosStart = (date: string) => new Date(Date.parse(`${date}T00:00:00.000Z`) - LAGOS_OFFSET_MS);

export type OverviewRange = { from: string; to: string; days: number };

export class OverviewRangeError extends Error {}

/**
 * Reads ?from=&to= (YYYY-MM-DD, Lagos days, both included). Both missing: the last 30 days up to
 * today. One missing: the other is the same day. At most 366 days.
 */
export const parseRange = (fromRaw: unknown, toRaw: unknown, now = new Date()): OverviewRange => {
	const given = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	let from = given(fromRaw);
	let to = given(toRaw);
	if (!from && !to) {
		to = lagosDate(now);
		from = addDays(to, -(DEFAULT_RANGE_DAYS - 1));
	}
	from ??= to;
	to ??= from;
	if (!isCalendarDate(from!) || !isCalendarDate(to!)) throw new OverviewRangeError("Use dates in the form YYYY-MM-DD.");
	const days = daysBetween(from!, to!);
	if (days < 1) throw new OverviewRangeError("The start date must be on or before the end date.");
	if (days > MAX_RANGE_DAYS) throw new OverviewRangeError(`Choose a range of at most ${MAX_RANGE_DAYS} days.`);
	return { from: from!, to: to!, days };
};

const previousRange = ({ from, days }: OverviewRange): OverviewRange => {
	const to = addDays(from, -1);
	return { from: addDays(to, -(days - 1)), to, days };
};

// --- Queries ------------------------------------------------------------------------------

const notTest = (exclude: boolean) =>
	exclude
		? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "Payment" tp WHERE tp."orderId" = o."id" AND tp."paystackResponse"->>'domain' = 'test')`
		: Prisma.empty;

/** Orders placed in [start, end), as a SQL condition on alias o. */
const placedIn = (range: OverviewRange) =>
	Prisma.sql`o."createdAt" >= ${lagosStart(range.from)} AND o."createdAt" < ${lagosStart(addDays(range.to, 1))}`;

/** Sales: paid, not cancelled, not test. Joins p (payment), t (totals), r (successful refund), i (items). */
const salesFrom = (range: OverviewRange, exclude: boolean) => Prisma.sql`
	FROM "Order" o
	JOIN "OrderPayment" p ON p."orderId" = o."id" AND p."status"::text IN ${PAID}
	LEFT JOIN "OrderTotals" t ON t."orderId" = o."id"
	LEFT JOIN "Refund" r ON r."orderId" = o."id" AND r."status" = 'SUCCESS'
	LEFT JOIN LATERAL (
		SELECT SUM(oi."priceKobo"::bigint * oi."quantity") AS "itemsKobo" FROM "OrderItem" oi WHERE oi."orderId" = o."id"
	) i ON true
	WHERE o."status" <> 'CANCELLED' AND ${placedIn(range)} ${notTest(exclude)}`;

const NET_REVENUE = Prisma.sql`GREATEST(COALESCE(t."grandTotalKobo", i."itemsKobo", 0) - COALESCE(r."amountKobo", 0), 0)`;

type Totals = { orders: number; revenueKobo: number };

const salesTotals = async (range: OverviewRange, exclude: boolean): Promise<Totals> => {
	const [row] = await prisma.$queryRaw<Array<{ orders: number; revenueKobo: bigint }>>`
		SELECT COUNT(*)::int AS "orders", COALESCE(SUM(${NET_REVENUE}), 0)::bigint AS "revenueKobo"
		${salesFrom(range, exclude)}`;
	return { orders: row?.orders ?? 0, revenueKobo: Number(row?.revenueKobo ?? 0) };
};

const newCustomers = (range: OverviewRange) =>
	prisma.user.count({
		where: { role: "USER", isEmailVerified: true, createdAt: { gte: lagosStart(range.from), lt: lagosStart(addDays(range.to, 1)) } },
	});

const dailySales = async (range: OverviewRange, exclude: boolean) => {
	const rows = await prisma.$queryRaw<Array<{ day: string; orders: number; revenueKobo: bigint }>>`
		SELECT to_char(o."createdAt" + interval '1 hour', 'YYYY-MM-DD') AS "day",
			COUNT(*)::int AS "orders", COALESCE(SUM(${NET_REVENUE}), 0)::bigint AS "revenueKobo"
		${salesFrom(range, exclude)}
		GROUP BY 1`;
	const byDay = new Map(rows.map((row) => [row.day, row]));
	return Array.from({ length: range.days }, (_, index) => {
		const day = addDays(range.from, index);
		const row = byDay.get(day);
		return { day, orders: row?.orders ?? 0, revenueKobo: Number(row?.revenueKobo ?? 0) };
	});
};

/** Every order placed in the range (paid or not), by status. */
const ordersByStatus = async (range: OverviewRange, exclude: boolean) => {
	const rows = await prisma.$queryRaw<Array<{ status: string; count: number }>>`
		SELECT o."status"::text AS "status", COUNT(*)::int AS "count"
		FROM "Order" o WHERE ${placedIn(range)} ${notTest(exclude)}
		GROUP BY 1`;
	const counts = new Map(rows.map((row) => [row.status, row.count]));
	return ORDER_STATUSES.map((status) => ({ status, count: counts.get(status) ?? 0 }));
};

/** Item sales (price x quantity, before discounts and delivery) of the period's sales, per category. */
const revenueByCategory = async (range: OverviewRange, exclude: boolean) => {
	const rows = await prisma.$queryRaw<Array<{ categoryId: string | null; name: string; units: number; revenueKobo: bigint }>>`
		WITH sales AS (SELECT o."id" ${salesFrom(range, exclude)})
		SELECT c."id" AS "categoryId", COALESCE(c."name", 'Uncategorised') AS "name",
			SUM(oi."quantity")::int AS "units", SUM(oi."priceKobo"::bigint * oi."quantity")::bigint AS "revenueKobo"
		FROM sales s
		JOIN "OrderItem" oi ON oi."orderId" = s."id"
		LEFT JOIN "Product" pr ON pr."id" = oi."productId"
		LEFT JOIN "Category" c ON c."id" = pr."categoryId"
		GROUP BY c."id", c."name"
		ORDER BY 4 DESC, 2 ASC`;
	return rows.map((row) => ({ ...row, revenueKobo: Number(row.revenueKobo) }));
};

/** Top 10 products of the period's sales, by units and by item sales. Deleted products keep their order-time name. */
const topProducts = async (range: OverviewRange, exclude: boolean, by: "units" | "revenue") => {
	const order = by === "units" ? Prisma.sql`ORDER BY 3 DESC, 4 DESC, 2 ASC` : Prisma.sql`ORDER BY 4 DESC, 3 DESC, 2 ASC`;
	const rows = await prisma.$queryRaw<Array<{ productId: string | null; name: string; units: number; revenueKobo: bigint }>>`
		WITH sales AS (SELECT o."id" ${salesFrom(range, exclude)})
		SELECT oi."productId" AS "productId", COALESCE(MAX(pr."name"), MAX(oi."name")) AS "name",
			SUM(oi."quantity")::int AS "units", SUM(oi."priceKobo"::bigint * oi."quantity")::bigint AS "revenueKobo"
		FROM sales s
		JOIN "OrderItem" oi ON oi."orderId" = s."id"
		LEFT JOIN "Product" pr ON pr."id" = oi."productId"
		GROUP BY oi."productId", CASE WHEN oi."productId" IS NULL THEN oi."name" END
		${order}
		LIMIT ${LIST_SIZE}`;
	return rows.map((row) => ({ ...row, revenueKobo: Number(row.revenueKobo) }));
};

const lowStock = async () => {
	const where = { isActive: true, stock: { lte: LOW_STOCK_THRESHOLD } };
	const [count, products] = await Promise.all([
		prisma.product.count({ where }),
		prisma.product.findMany({
			where,
			orderBy: [{ stock: "asc" }, { name: "asc" }],
			take: LIST_SIZE,
			select: { id: true, name: true, sku: true, stock: true },
		}),
	]);
	return { threshold: LOW_STOCK_THRESHOLD, count, products };
};

// --- Order rows (recent orders and the "needs attention" lists) ---------------------------

type OrderRow = {
	id: string;
	createdAt: Date;
	status: string;
	paymentStatus: string | null;
	customerName: string | null;
	customerEmail: string;
	itemCount: number;
	totalKobo: bigint;
};

const orderRows = async (condition: Prisma.Sql, orderBy: Prisma.Sql, exclude: boolean) => {
	const [rows, [{ count }]] = await Promise.all([
		prisma.$queryRaw<OrderRow[]>`
			SELECT o."id", o."createdAt", o."status"::text AS "status", p."status"::text AS "paymentStatus",
				u."name" AS "customerName", u."email" AS "customerEmail",
				COALESCE(i."itemCount", 0)::int AS "itemCount",
				COALESCE(t."grandTotalKobo", i."itemsKobo", 0)::bigint AS "totalKobo"
			FROM "Order" o
			JOIN "User" u ON u."id" = o."userId"
			LEFT JOIN "OrderPayment" p ON p."orderId" = o."id"
			LEFT JOIN "OrderTotals" t ON t."orderId" = o."id"
			LEFT JOIN LATERAL (
				SELECT SUM(oi."quantity") AS "itemCount", SUM(oi."priceKobo"::bigint * oi."quantity") AS "itemsKobo"
				FROM "OrderItem" oi WHERE oi."orderId" = o."id"
			) i ON true
			WHERE ${condition} ${notTest(exclude)}
			${orderBy}
			LIMIT ${LIST_SIZE}`,
		prisma.$queryRaw<Array<{ count: number }>>`
			SELECT COUNT(*)::int AS "count" FROM "Order" o
			LEFT JOIN "OrderPayment" p ON p."orderId" = o."id"
			WHERE ${condition} ${notTest(exclude)}`,
	]);
	return {
		count,
		orders: rows.map((row) => ({
			id: row.id,
			createdAt: row.createdAt,
			status: row.status,
			paymentStatus: row.paymentStatus,
			paid: row.paymentStatus !== null && ["SUCCESS", "REFUND_PENDING", "REFUNDED", "REFUND_FAILED"].includes(row.paymentStatus),
			customerName: row.customerName,
			customerEmail: row.customerEmail,
			itemCount: row.itemCount,
			totalKobo: Number(row.totalKobo),
		})),
	};
};

const OLDEST_FIRST = Prisma.sql`ORDER BY o."createdAt" ASC, o."id" ASC`;

/** Current state, whatever the range: what someone needs to act on. Oldest first. */
const needsAttention = async (exclude: boolean) => {
	const [toFulfil, awaitingPayment, refundProblems] = await Promise.all([
		// Paid, but not yet being worked on.
		orderRows(Prisma.sql`o."status" = 'PENDING_FULFILLMENT' AND p."status"::text IN ${PAID}`, OLDEST_FIRST, exclude),
		// Not cancelled, and the payment never went through.
		orderRows(Prisma.sql`o."status" <> 'CANCELLED' AND (p."id" IS NULL OR p."status"::text IN ('PENDING', 'FAILED', 'ABANDONED'))`, OLDEST_FIRST, exclude),
		// A refund that failed and needs doing by hand.
		orderRows(
			Prisma.sql`(p."status" = 'REFUND_FAILED' OR EXISTS (SELECT 1 FROM "Refund" rf WHERE rf."orderId" = o."id" AND rf."status" = 'FAILED'))`,
			OLDEST_FIRST,
			exclude,
		),
	]);
	return { toFulfil, awaitingPayment, refundProblems };
};

// --- Orders for the export ----------------------------------------------------------------

/** The most orders one export lists; past this, the file says the list was cut short. */
export const EXPORT_ORDER_LIMIT = 5000;

export type ExportOrder = {
	id: string;
	createdAt: Date;
	status: string;
	paymentStatus: string | null;
	itemCount: number;
	totalKobo: number;
	refundedKobo: number;
};

/**
 * Every order placed in the range (paid or not; test orders left out with a live key), oldest
 * first, for the export. No customer details: the query doesn't touch the User table, so a shared
 * or lost file can't expose a shopper.
 */
export const exportOrders = async (range: OverviewRange) => {
	const rows = await prisma.$queryRaw<Array<Omit<ExportOrder, "totalKobo" | "refundedKobo"> & { totalKobo: bigint; refundedKobo: bigint }>>`
		SELECT o."id", o."createdAt", o."status"::text AS "status", p."status"::text AS "paymentStatus",
			COALESCE(i."itemCount", 0)::int AS "itemCount",
			COALESCE(t."grandTotalKobo", i."itemsKobo", 0)::bigint AS "totalKobo",
			COALESCE((SELECT SUM(rf."amountKobo") FROM "Refund" rf WHERE rf."orderId" = o."id" AND rf."status" = 'SUCCESS'), 0)::bigint AS "refundedKobo"
		FROM "Order" o
		LEFT JOIN "OrderPayment" p ON p."orderId" = o."id"
		LEFT JOIN "OrderTotals" t ON t."orderId" = o."id"
		LEFT JOIN LATERAL (
			SELECT SUM(oi."quantity") AS "itemCount", SUM(oi."priceKobo"::bigint * oi."quantity") AS "itemsKobo"
			FROM "OrderItem" oi WHERE oi."orderId" = o."id"
		) i ON true
		WHERE ${placedIn(range)} ${notTest(excludesTestPayments())}
		ORDER BY o."createdAt" ASC, o."id" ASC
		LIMIT ${EXPORT_ORDER_LIMIT + 1}`;
	return {
		truncated: rows.length > EXPORT_ORDER_LIMIT,
		orders: rows.slice(0, EXPORT_ORDER_LIMIT).map((row): ExportOrder => ({ ...row, totalKobo: Number(row.totalKobo), refundedKobo: Number(row.refundedKobo) })),
	};
};

// --- The overview -------------------------------------------------------------------------

/** Percentage change from previous to current, one decimal; null when there's nothing to compare with. */
export const percentChange = (current: number, previous: number) =>
	previous === 0 ? null : Math.round(((current - previous) / previous) * 1000) / 10;

const kpi = (value: number, previous: number) => ({ value, previous, changePct: percentChange(value, previous) });
const average = ({ orders, revenueKobo }: Totals) => (orders > 0 ? Math.round(revenueKobo / orders) : 0);

export const getOverview = async (range: OverviewRange) => {
	const exclude = excludesTestPayments();
	const previous = previousRange(range);
	const [current, before, customersNow, customersBefore, daily, statuses, categories, byUnits, byRevenue, stock, attention, recent] =
		await Promise.all([
			salesTotals(range, exclude),
			salesTotals(previous, exclude),
			newCustomers(range),
			newCustomers(previous),
			dailySales(range, exclude),
			ordersByStatus(range, exclude),
			revenueByCategory(range, exclude),
			topProducts(range, exclude, "units"),
			topProducts(range, exclude, "revenue"),
			lowStock(),
			needsAttention(exclude),
			orderRows(placedIn(range), Prisma.sql`ORDER BY o."createdAt" DESC, o."id" DESC`, exclude),
		]);

	return {
		range,
		previousRange: previous,
		timezone: "Africa/Lagos",
		includesTestPayments: !exclude,
		kpis: {
			revenueKobo: kpi(current.revenueKobo, before.revenueKobo),
			orders: kpi(current.orders, before.orders),
			averageOrderValueKobo: kpi(average(current), average(before)),
			newCustomers: kpi(customersNow, customersBefore),
		},
		daily,
		ordersByStatus: statuses,
		revenueByCategory: categories,
		topProducts: { byUnits, byRevenue },
		lowStock: stock,
		needsAttention: attention,
		recentOrders: recent.orders,
	};
};
