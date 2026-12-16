import { prisma } from "../../utils/prisma";

/**
 * Order figures for the admin customer list, customer detail and dashboard. All amounts are kobo.
 *
 * - An order counts as paid when its payment was taken: SUCCESS, or a refund started/finished/failed
 *   after that. Orders without a payment row, or with PENDING/FAILED/ABANDONED, are unpaid.
 * - orderCount: paid orders that aren't cancelled.
 * - totalSpentKobo: grand totals of paid orders (cancelled ones included) minus successful refunds,
 *   so a cancelled and refunded order nets to 0, while one whose refund hasn't gone through still counts.
 * - avgOrderValueKobo: totalSpentKobo / orderCount, rounded; 0 when there are no orders.
 */
export type OrderStats = {
	orderCount: number;
	totalSpentKobo: number;
	avgOrderValueKobo: number;
};

export const EMPTY_ORDER_STATS: OrderStats = { orderCount: 0, totalSpentKobo: 0, avgOrderValueKobo: 0 };

const withAverage = (orderCount: number, totalSpentKobo: number): OrderStats => ({
	orderCount,
	totalSpentKobo,
	avgOrderValueKobo: orderCount > 0 ? Math.round(totalSpentKobo / orderCount) : 0,
});

type StatsRow = { userId: string; orderCount: number; totalSpentKobo: bigint };

// One grouped query for any number of customers. OrderPayment, OrderTotals and Refund are each
// unique per order, so the joins never duplicate an order's row.
const queryStats = (userIds?: string[]) =>
	prisma.$queryRaw<StatsRow[]>`
		SELECT o."userId",
			(COUNT(*) FILTER (WHERE o."status" <> 'CANCELLED'))::int AS "orderCount",
			GREATEST(
				COALESCE(SUM(t."grandTotalKobo"), 0)
					- COALESCE(SUM(r."amountKobo") FILTER (WHERE r."status" = 'SUCCESS'), 0),
				0
			)::bigint AS "totalSpentKobo"
		FROM "Order" o
		JOIN "OrderPayment" p ON p."orderId" = o."id"
		LEFT JOIN "OrderTotals" t ON t."orderId" = o."id"
		LEFT JOIN "Refund" r ON r."orderId" = o."id"
		WHERE p."status" IN ('SUCCESS', 'REFUND_PENDING', 'REFUNDED', 'REFUND_FAILED')
			AND (${userIds ?? null}::text[] IS NULL OR o."userId" = ANY(${userIds ?? null}::text[]))
		GROUP BY o."userId"`;

/** Stats per customer id; customers with no paid orders get zeros. */
export const getCustomerOrderStats = async (userIds: string[]): Promise<Map<string, OrderStats>> => {
	const stats = new Map<string, OrderStats>(userIds.map((id) => [id, EMPTY_ORDER_STATS]));
	if (userIds.length === 0) return stats;
	for (const row of await queryStats(userIds)) {
		stats.set(row.userId, withAverage(row.orderCount, Number(row.totalSpentKobo)));
	}
	return stats;
};

/** The same figures across every customer, for the dashboard. */
export const getStoreOrderStats = async (): Promise<OrderStats> => {
	let orderCount = 0;
	let totalSpentKobo = 0;
	for (const row of await queryStats()) {
		orderCount += row.orderCount;
		totalSpentKobo += Number(row.totalSpentKobo);
	}
	return withAverage(orderCount, totalSpentKobo);
};
