import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Emails are captured instead of sent; a test can make sending fail.
const sent: Array<{ to: string; subject: string; text: string }> = [];
let failMail = false;
vi.mock("../../utils/sendMail/nodeMailer", () => ({
	default: vi.fn(async (to: string, subject: string, text: string) => {
		if (failMail) throw new Error("simulated mail failure");
		sent.push({ to, subject, text });
	}),
}));

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { adminSignIn, confirmPassword, expirePasswordCheck } from "../../test-utils/admin-session";
import { OrderStatus } from "../../generated/prisma/client";

// Own users, station and orders (stamped), all removed afterwards.
const stamp = Date.now();
const PASSWORD = "Pickup-order-pass-123!";
const userIds: string[] = [];
let adminToken = "";
let customer = { id: "", email: "", token: "" };
let other = { id: "", email: "", token: "" };
let stationId = "";

const DRIVER = { driver_name: "Musa Bello", driver_phone: "0802 555 1234", waybill_number: "WB-2026/001" };

const createUser = async (label: string, role: "ADMIN" | "USER" = "USER") => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `pickup-order-${label}-${stamp}@example.com`, name: `Pickup ${label}`, password: hash, passwordHash: hash, role, isEmailVerified: true },
	});
	userIds.push(user.id);
	return user;
};

const createOrder = async (status: OrderStatus, userId = customer.id, pickup = true) =>
	prisma.order.create({
		data: {
			userId,
			status,
			...(pickup
				? {
						pickup: {
							create: {
								stationId,
								stationName: `Order park ${stamp}`,
								stationAddress: "3 Park Road, Yaba",
								state: "LAGOS",
								city: "Yaba",
								latitude: 6.5,
								longitude: 3.37,
								logisticsName: "Park Logistics",
								logisticsPhone: "+2348033333333",
								contactName: "Ada Obi",
								contactPhone: "+2348031234567",
							},
						},
					}
				: { address: { create: { state: "Lagos", city: "Ikeja", street: "1 Test Street", phone: "08031234567" } } }),
		},
	});

const admin = (path: string, body: object = {}, token = adminToken) =>
	request(app).post(`/api/admin/pickup-orders/${path}`).set("Authorization", `Bearer ${token}`).send(body);
const statusOf = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
const noticesFor = (orderId: string) => prisma.customerNotification.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
	const station = await prisma.pickupStation.create({
		data: { name: `Order park ${stamp}`, address: "3 Park Road, Yaba", state: "LAGOS", city: "Yaba", latitude: 6.5, longitude: 3.37, logisticsName: "Park Logistics", logisticsPhone: "+2348033333333" },
	});
	stationId = station.id;

	const adminUser = await createUser("admin", "ADMIN");
	const login = await adminSignIn(app, adminUser.email, PASSWORD);
	expect(login.status).toBe(200);
	adminToken = login.body.accessToken;

	for (const [label, target] of [["customer", customer], ["other", other]] as const) {
		const user = await createUser(label);
		const res = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
		expect(res.status).toBe(200);
		Object.assign(target, { id: user.id, email: user.email, token: res.body.accessToken });
	}
});

afterAll(async () => {
	const orders = await prisma.order.findMany({ where: { userId: { in: userIds } }, select: { id: true } });
	const orderIds = orders.map((o) => o.id);
	await prisma.customerNotification.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.orderPickup.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderAddress.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
	await prisma.pickupStation.deleteMany({ where: { id: stationId } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.adminRecoveryCode.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

describe("pickup order steps", () => {
	it("goes confirmed -> dispatched -> ready for pickup -> collected, recording the driver and each time", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);

		const dispatched = await admin(`${order.id}/dispatch`, DRIVER);
		expect(dispatched.status).toBe(200);
		expect(dispatched.body.data.status).toBe("dispatched");
		expect(dispatched.body.data.pickup).toMatchObject({ driver_name: "Musa Bello", driver_phone: "+2348025551234", waybill_number: "WB-2026/001" });
		expect(dispatched.body.data.pickup.dispatched_at).toBeTruthy();

		const ready = await admin(`${order.id}/ready`);
		expect(ready.status).toBe(200);
		expect(ready.body.data.status).toBe("ready_for_pickup");
		expect(ready.body.data.pickup.ready_at).toBeTruthy();

		const collected = await admin(`${order.id}/collected`);
		expect(collected.status).toBe(200);
		expect(collected.body.data.status).toBe("collected");
		expect(collected.body.data.pickup.collected_at).toBeTruthy();
	});

	it("refuses a step out of order, a repeated step and any step after collected", async () => {
		const pending = await createOrder(OrderStatus.PENDING_FULFILLMENT);
		expect((await admin(`${pending.id}/dispatch`, DRIVER)).status).toBe(409);
		expect((await admin(`${pending.id}/ready`)).status).toBe(409);

		const confirmed = await createOrder(OrderStatus.PROCESSING);
		expect((await admin(`${confirmed.id}/ready`)).status).toBe(409);
		expect((await admin(`${confirmed.id}/collected`)).status).toBe(409);
		expect((await admin(`${confirmed.id}/dispatch`, DRIVER)).status).toBe(200);
		expect((await admin(`${confirmed.id}/dispatch`, DRIVER)).status).toBe(409);
		expect((await admin(`${confirmed.id}/collected`)).status).toBe(409);

		const done = await createOrder(OrderStatus.COLLECTED);
		for (const step of ["dispatch", "ready", "collected"]) {
			expect((await admin(`${done.id}/${step}`, DRIVER)).status, step).toBe(409);
		}
		const cancelled = await createOrder(OrderStatus.CANCELLED);
		expect((await admin(`${cancelled.id}/dispatch`, DRIVER)).status).toBe(409);

		expect(await statusOf(pending.id)).toBe(OrderStatus.PENDING_FULFILLMENT);
		expect(await statusOf(confirmed.id)).toBe(OrderStatus.DISPATCHED);
		expect(await noticesFor(pending.id)).toHaveLength(0);
		expect(await noticesFor(confirmed.id)).toHaveLength(1);
	});

	it("checks the dispatch form and leaves the order as it was", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		const bad = await admin(`${order.id}/dispatch`, { driver_name: "  ", driver_phone: "12345", waybill_number: "<script>" });
		expect(bad.status).toBe(400);
		expect(Object.keys(bad.body.fields).sort()).toEqual(["driver_name", "driver_phone", "waybill_number"]);
		expect(await statusOf(order.id)).toBe(OrderStatus.PROCESSING);
		expect(await noticesFor(order.id)).toHaveLength(0);

		// The waybill is optional.
		const ok = await admin(`${order.id}/dispatch`, { driver_name: "Musa Bello", driver_phone: "08025551234" });
		expect(ok.status).toBe(200);
		expect(ok.body.data.pickup.waybill_number).toBeNull();
	});

	it("applies a step once when two admins press it together", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		const results = await Promise.all([admin(`${order.id}/dispatch`, DRIVER), admin(`${order.id}/dispatch`, DRIVER)]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(await noticesFor(order.id)).toHaveLength(1);
		expect(sent.filter((m) => m.subject.includes(order.id.slice(-8).toUpperCase()))).toHaveLength(1);
	});

	it("keeps pickup steps off the general status form, and shipping off pickup orders", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		const form = (status: string) =>
			request(app).put(`/api/orders/update-order-status/${order.id}`).set("Authorization", `Bearer ${adminToken}`).send({ status });
		for (const status of ["dispatched", "ready_for_pickup", "collected"]) {
			expect((await form(status)).status, status).toBe(400);
		}
		expect((await form("shipped")).status).toBe(409);

		// A home-delivery order has no pickup steps.
		const home = await createOrder(OrderStatus.PROCESSING, customer.id, false);
		expect((await admin(`${home.id}/dispatch`, DRIVER)).status).toBe(404);
		expect(await statusOf(home.id)).toBe(OrderStatus.PROCESSING);

		// Once dispatched it can't be cancelled from the admin.
		expect((await admin(`${order.id}/dispatch`, DRIVER)).status).toBe(200);
		const cancel = await request(app).post(`/api/orders/${order.id}/cancel`).set("Authorization", `Bearer ${adminToken}`).send();
		expect(cancel.status).toBe(409);
		expect(await statusOf(order.id)).toBe(OrderStatus.DISPATCHED);
	});

	it("is for admins only", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		expect((await admin(`${order.id}/dispatch`, DRIVER, customer.token)).status).toBe(403);
		expect((await request(app).post(`/api/admin/pickup-orders/${order.id}/dispatch`).send(DRIVER)).status).toBe(401);
		expect((await admin("not-a-uuid/dispatch", DRIVER)).status).toBe(404);
		expect(await statusOf(order.id)).toBe(OrderStatus.PROCESSING);
	});
});

describe("customer notices", () => {
	it("emails and notifies in-app at Dispatched (with the driver) and Ready, not at Collected", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		const number = order.id.slice(-8).toUpperCase();
		await admin(`${order.id}/dispatch`, DRIVER);
		await admin(`${order.id}/ready`);
		await admin(`${order.id}/collected`);

		const notices = await noticesFor(order.id);
		expect(notices.map((n) => n.type)).toEqual(["ORDER_DISPATCHED", "ORDER_READY_FOR_PICKUP"]);
		expect(notices.every((n) => n.userId === customer.id)).toBe(true);
		expect(notices[0].message).toContain("Musa Bello, +2348025551234");
		expect(notices[0].message).toContain("WB-2026/001");
		expect(notices[1].message).toContain("3 Park Road, Yaba");

		const mails = sent.filter((m) => m.to === customer.email && m.subject.includes(number));
		expect(mails.map((m) => m.subject)).toEqual([`Order ${number} is on its way`, `Order ${number} is ready for pickup`]);
		expect(mails[0].text).toContain("Musa Bello, +2348025551234");
		expect(mails[1].text).toContain("Park Logistics, +2348033333333");
	});

	it("still moves the order and keeps the in-app notice when the email fails", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		failMail = true;
		try {
			expect((await admin(`${order.id}/dispatch`, DRIVER)).status).toBe(200);
		} finally {
			failMail = false;
		}
		expect(await statusOf(order.id)).toBe(OrderStatus.DISPATCHED);
		expect(await noticesFor(order.id)).toHaveLength(1);
	});

	it("lets a customer read and mark only their own notices", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		await admin(`${order.id}/dispatch`, DRIVER);
		await admin(`${order.id}/ready`);

		const mine = (token = customer.token) => request(app).get("/api/user/notifications").set("Authorization", `Bearer ${token}`);
		const list = await mine();
		expect(list.status).toBe(200);
		const unreadBefore = list.body.data.unread_count;
		const notice = list.body.data.notifications.find((n: any) => n.order_id === order.id);
		expect(notice).toMatchObject({ type: "ORDER_READY_FOR_PICKUP", is_read: false, link: "/dashboard" });

		// Someone else's list is empty, and they can't mark this one.
		expect((await mine(other.token)).body.data).toEqual({ unread_count: 0, notifications: [] });
		const foreign = await request(app).post(`/api/user/notifications/${notice.id}/read`).set("Authorization", `Bearer ${other.token}`);
		expect(foreign.status).toBe(404);
		expect((await prisma.customerNotification.findUniqueOrThrow({ where: { id: notice.id } })).isRead).toBe(false);
		await request(app).post("/api/user/notifications/read-all").set("Authorization", `Bearer ${other.token}`);
		expect((await mine()).body.data.unread_count).toBe(unreadBefore);

		expect((await request(app).post(`/api/user/notifications/${notice.id}/read`).set("Authorization", `Bearer ${customer.token}`)).status).toBe(200);
		expect((await mine()).body.data.unread_count).toBe(unreadBefore - 1);
		expect((await request(app).post("/api/user/notifications/read-all").set("Authorization", `Bearer ${customer.token}`)).status).toBe(200);
		expect((await mine()).body.data.unread_count).toBe(0);

		expect((await request(app).get("/api/user/notifications")).status).toBe(401);
	});
});

describe("pickup label", () => {
	it("shows the person collecting, their phone, the park and the order number, after a recent password check", async () => {
		const order = await createOrder(OrderStatus.PROCESSING);
		const label = () => request(app).get(`/api/admin/pickup-orders/${order.id}/label`).set("Authorization", `Bearer ${adminToken}`);

		const res = await label();
		expect(res.status).toBe(200);
		expect(res.body.data).toMatchObject({
			order_number: order.id.slice(-8).toUpperCase(),
			customer_name: "Ada Obi",
			customer_phone: "+2348031234567",
			station_name: `Order park ${stamp}`,
			station_address: "3 Park Road, Yaba",
			logistics_name: "Park Logistics",
		});

		await expirePasswordCheck(adminToken);
		expect((await label()).status).toBe(403);
		expect((await confirmPassword(app, adminToken, PASSWORD)).status).toBe(200);
		expect((await label()).status).toBe(200);

		expect((await request(app).get(`/api/admin/pickup-orders/${order.id}/label`).set("Authorization", `Bearer ${customer.token}`)).status).toBe(403);
	});
});
