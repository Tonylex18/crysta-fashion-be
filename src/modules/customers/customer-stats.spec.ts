import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../app";
import { adminSignIn, expirePasswordCheck } from "../../test-utils/admin-session";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { getCustomerOrderStats, getStoreOrderStats } from "./customer-stats";

const stamp = Date.now();
const PASSWORD = "Stats-password-123!";
const userIds: string[] = [];
const orderIds: string[] = [];

const createUser = async (label: string, role: "USER" | "ADMIN") => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `stats-${label}-${stamp}@example.com`, name: `Stats ${label}`, password: hash, passwordHash: hash, isEmailVerified: true, role },
	});
	userIds.push(user.id);
	return user;
};

type OrderSpec = {
	totalKobo: number;
	status?: "PENDING_FULFILLMENT" | "DELIVERED" | "CANCELLED";
	payment?: "SUCCESS" | "PENDING" | "REFUNDED" | null;
	refundKobo?: number;
};

const createOrder = async (userId: string, spec: OrderSpec) => {
	const reference = `STATS_${stamp}_${orderIds.length}`;
	const order = await prisma.order.create({
		data: {
			userId,
			status: spec.status ?? "PENDING_FULFILLMENT",
			totals: {
				create: { itemsSubtotalKobo: spec.totalKobo, discountsTotalKobo: 0, shippingFeeKobo: 0, taxKobo: 0, grandTotalKobo: spec.totalKobo },
			},
			...(spec.payment && { payment: { create: { provider: "PAYSTACK", reference, status: spec.payment } } }),
			...(spec.refundKobo && { refunds: { create: { paymentReference: reference, amountKobo: spec.refundKobo, status: "SUCCESS" } } }),
		},
	});
	orderIds.push(order.id);
	return order;
};

// admin: password confirmed (signed in just now); staleAdmin: a session whose check is older than 5 minutes.
let admin: { accessToken: string };
let staleAdmin: { accessToken: string };
let buyer: { id: string };
let newcomer: { id: string };
let unpaidOnly: { id: string };

beforeAll(async () => {
	const adminUser = await createUser("admin", "ADMIN");
	buyer = await createUser("buyer", "USER");
	newcomer = await createUser("newcomer", "USER");
	unpaidOnly = await createUser("unpaid", "USER");

	// Two paid orders and one that was cancelled and refunded in full.
	await createOrder(buyer.id, { totalKobo: 4_100_000, payment: "SUCCESS", status: "DELIVERED" });
	await createOrder(buyer.id, { totalKobo: 1_250_050, payment: "SUCCESS" });
	await createOrder(buyer.id, { totalKobo: 900_000, payment: "REFUNDED", status: "CANCELLED", refundKobo: 900_000 });
	// Never paid: a pending payment and an order with no payment row.
	await createOrder(unpaidOnly.id, { totalKobo: 700_000, payment: "PENDING" });
	await createOrder(unpaidOnly.id, { totalKobo: 300_000, payment: null });

	const login = await adminSignIn(app, adminUser.email, PASSWORD);
	expect(login.status).toBe(200);
	admin = { accessToken: login.body.accessToken };
	const second = await adminSignIn(app, adminUser.email, PASSWORD);
	expect(second.status).toBe(200);
	await expirePasswordCheck(second.body.accessToken);
	staleAdmin = { accessToken: second.body.accessToken };
});

afterAll(async () => {
	await prisma.refund.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderPayment.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderTotals.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

const asAdmin = (path: string, withReauth = true) =>
	request(app).get(path).set("Authorization", `Bearer ${(withReauth ? admin : staleAdmin).accessToken}`);

const BUYER_STATS = {
	orderCount: 2,
	totalSpentKobo: 5_350_050,
	avgOrderValueKobo: 2_675_025,
};
const ZERO_STATS = { orderCount: 0, totalSpentKobo: 0, avgOrderValueKobo: 0 };

describe("admin customer order stats", () => {
	it("still requires a re-auth grant for customer data", async () => {
		expect((await asAdmin("/api/user/get-all-users", false)).status).toBe(403);
		expect((await asAdmin(`/api/user/get-a-user/${buyer.id}`, false)).status).toBe(403);
	});

	it("requires a re-auth grant for admins reading orders, but not for customers reading their own", async () => {
		const order = await prisma.order.findFirstOrThrow({ where: { userId: buyer.id }, include: { payment: true } });
		for (const path of ["/api/orders/get-all-orders", "/api/orders", `/api/orders/${order.id}`, `/api/orders/by-reference/${order.payment!.reference}`]) {
			const denied = await asAdmin(path, false);
			expect(denied.status).toBe(403);
			expect(denied.body.code).toBe("REAUTH_REQUIRED");
			expect((await asAdmin(path)).status).toBe(200);
		}

		const login = await request(app).post("/api/user/login").send({ email: `stats-buyer-${stamp}@example.com`, password: PASSWORD });
		const asBuyer = (path: string) => request(app).get(path).set("Authorization", `Bearer ${login.body.accessToken}`);
		expect((await asBuyer("/api/orders")).status).toBe(200);
		expect((await asBuyer(`/api/orders/${order.id}`)).status).toBe(200);
		expect((await asBuyer(`/api/orders/by-reference/${order.payment!.reference}`)).status).toBe(200);
	});

	it("lists every customer with paid, non-cancelled order count, spend net of refunds, and average", async () => {
		const res = await asAdmin("/api/user/get-all-users");
		expect(res.status).toBe(200);
		const byId = new Map<string, any>(res.body.data.map((u: any) => [u.id, u]));

		expect(byId.get(buyer.id)).toMatchObject(BUYER_STATS);
		expect(byId.get(newcomer.id)).toMatchObject(ZERO_STATS);
		expect(byId.get(unpaidOnly.id)).toMatchObject(ZERO_STATS);
		// Admin accounts are not customers.
		expect(res.body.data.every((u: any) => u.role === "USER")).toBe(true);
		const adminIds = (await prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true } })).map((u) => u.id);
		expect(adminIds.length).toBeGreaterThan(0);
		expect(adminIds.some((id) => byId.has(id))).toBe(false);
		// Every row carries the figures, whether or not the customer has orders.
		for (const user of res.body.data) {
			expect(Number.isInteger(user.orderCount)).toBe(true);
			expect(Number.isInteger(user.totalSpentKobo)).toBe(true);
			expect(Number.isInteger(user.avgOrderValueKobo)).toBe(true);
		}
	});

	it("gives the single-customer view the same figures", async () => {
		const res = await asAdmin(`/api/user/get-a-user/${buyer.id}`);
		expect(res.status).toBe(200);
		expect(res.body.data).toMatchObject(BUYER_STATS);

		const empty = await asAdmin(`/api/user/get-a-user/${newcomer.id}`);
		expect(empty.body.data).toMatchObject(ZERO_STATS);
	});

	it("gives the dashboard store-wide totals that match the sum of every customer", async () => {
		const res = await asAdmin("/api/orders/get-all-orders");
		expect(res.status).toBe(200);
		expect(res.body.summary).toEqual(await getStoreOrderStats());

		// Every account, admins included: the store total covers all orders.
		const allIds = (await prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
		const perUser = [...(await getCustomerOrderStats(allIds)).values()];
		const orderCount = perUser.reduce((sum, u) => sum + u.orderCount, 0);
		const totalSpentKobo = perUser.reduce((sum, u) => sum + u.totalSpentKobo, 0);
		expect(res.body.summary.orderCount).toBe(orderCount);
		expect(res.body.summary.totalSpentKobo).toBe(totalSpentKobo);
	});

	it("doesn't send store-wide totals to customers", async () => {
		const login = await request(app).post("/api/user/login").send({ email: `stats-buyer-${stamp}@example.com`, password: PASSWORD });
		expect(login.status).toBe(200);
		const res = await request(app).get("/api/orders").set("Authorization", `Bearer ${login.body.accessToken}`);
		expect(res.status).toBe(200);
		expect(res.body.orders).toHaveLength(3);
		expect(res.body.summary).toBeUndefined();
	});
});
