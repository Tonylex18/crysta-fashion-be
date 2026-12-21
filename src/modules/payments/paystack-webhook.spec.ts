import "dotenv/config";
import crypto from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Paystack's verify call returns whatever the test registers for a reference.
const verified = new Map<string, Record<string, unknown>>();
vi.mock("./paystack.service", () => ({
	paystackService: {
		verifyTransaction: vi.fn(async (reference: string) => verified.get(reference) ?? { status: "failed", reference }),
		initializeTransaction: vi.fn(),
	},
}));

// Emails are captured instead of sent.
const sent: Array<{ to: string; subject: string }> = [];
vi.mock("../../utils/sendMail/nodeMailer", () => ({
	default: vi.fn(async (to: string, subject: string) => {
		sent.push({ to, subject });
	}),
}));

// Admin notifications go through the real service unless a test makes the write fail.
let failNotifications = false;
vi.mock("../notifications/admin-notification.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../notifications/admin-notification.service")>();
	return {
		...actual,
		createAdminNotificationsForChannel: vi.fn(async (...args: Parameters<typeof actual.createAdminNotificationsForChannel>) => {
			if (failNotifications) throw new Error("simulated notification write failure");
			return actual.createAdminNotificationsForChannel(...args);
		}),
	};
});

import { app } from "../../app";
import logger from "../../utils/logging";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";

const stamp = Date.now();
const SECRET = "sk_test_webhook_spec_only";
const STOCK = 10;
const QUANTITY = 2;
const PRICE_KOBO = 1_500_000;
const SHIPPING_KOBO = 250_000;
const GRAND_TOTAL_KOBO = PRICE_KOBO * QUANTITY + SHIPPING_KOBO;

const previousSecret = process.env.PAYSTACK_SECRET_KEY;
const PASSWORD = "Webhook-password-123!";
let userId: string;
let stationId = "";
let customerEmail: string;
const productIds: string[] = [];
const checkoutIds: string[] = [];
const references: string[] = [];

const createProduct = async (label: string) => {
	const product = await prisma.product.create({
		data: { name: `Webhook ${label}`, slug: `webhook-${label}-${stamp}`, priceKobo: PRICE_KOBO, price: PRICE_KOBO / 100, stock: STOCK, weightGrams: 500 },
	});
	productIds.push(product.id);
	return product;
};

// A checkout waiting for payment, as initialise-payment leaves it, and Paystack's verified charge for it.
const createPaidCheckout = async (label: string, pickupStationId?: string) => {
	const product = await createProduct(label);
	const reference = `CHK_webhook_${label}_${stamp}`;
	const checkout = await prisma.checkout.create({
		data: {
			userId,
			status: "AWAITING_PAYMENT",
			expiresAt: new Date(Date.now() + 30 * 60 * 1000),
			paystackReference: reference,
			items: {
				create: { productId: product.id, name: product.name, priceKobo: PRICE_KOBO, weightGrams: 500, quantity: QUANTITY },
			},
			pricing: {
				create: { itemsSubtotalKobo: PRICE_KOBO * QUANTITY, discountsTotalKobo: 0, shippingFeeKobo: SHIPPING_KOBO, taxKobo: 0, grandTotalKobo: GRAND_TOTAL_KOBO },
			},
			...(pickupStationId
				? { pickup: { create: { stationId: pickupStationId, contactName: "Ada Obi", contactPhone: "+2348031234567" } } }
				: { shippingAddress: { create: { state: "Lagos", city: "Ikeja", street: "1 Test Street", phone: "08000000000" } } }),
		},
	});
	checkoutIds.push(checkout.id);
	references.push(reference);
	verified.set(reference, {
		status: "success",
		reference,
		amount: GRAND_TOTAL_KOBO,
		currency: "NGN",
		paid_at: new Date().toISOString(),
		customer: { email: customerEmail },
		metadata: { checkout_id: checkout.id },
	});
	return { product, checkout, reference };
};

// The webhook as Paystack sends it: the raw JSON body signed with HMAC-SHA512 of the secret key.
const sendWebhook = (reference: string, signature?: string) => {
	const body = JSON.stringify({ event: "charge.success", data: { reference, status: "success", amount: GRAND_TOTAL_KOBO } });
	return request(app)
		.post("/api/payments/paystack/webhook")
		.set("Content-Type", "application/json")
		.set("x-paystack-signature", signature ?? crypto.createHmac("sha512", SECRET).update(body).digest("hex"))
		.send(body);
};

const ordersFor = (reference: string) => prisma.order.findMany({ where: { payment: { reference } }, include: { totals: true, items: true } });

const expectSingleOrder = async (reference: string, productId: string, checkoutId: string) => {
	const orders = await ordersFor(reference);
	expect(orders).toHaveLength(1);
	expect(orders[0].totals?.grandTotalKobo).toBe(GRAND_TOTAL_KOBO);
	expect(orders[0].items).toHaveLength(1);

	// Stock taken once, one payment record, checkout closed.
	expect((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stock).toBe(STOCK - QUANTITY);
	expect(await prisma.payment.count({ where: { reference } })).toBe(1);
	expect((await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId } })).status).toBe("COMPLETED");
	return orders[0];
};

beforeAll(async () => {
	process.env.PAYSTACK_SECRET_KEY = SECRET;
	customerEmail = `webhook-customer-${stamp}@example.com`;
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: customerEmail, name: "Webhook Test", password: hash, passwordHash: hash, isEmailVerified: true },
	});
	userId = user.id;
});

afterAll(async () => {
	process.env.PAYSTACK_SECRET_KEY = previousSecret;
	const orders = await prisma.order.findMany({ where: { userId }, select: { id: true } });
	const orderIds = orders.map((o) => o.id);
	for (const reference of references) {
		await prisma.adminNotification.deleteMany({ where: { metadata: { path: ["reference"], equals: reference } } });
	}
	for (const productId of productIds) {
		await prisma.adminNotification.deleteMany({ where: { metadata: { path: ["productId"], equals: productId } } });
	}
	await prisma.payment.deleteMany({ where: { userId } });
	await prisma.orderPayment.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderTotals.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderAddress.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderPickup.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
	await prisma.checkoutItem.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutPricing.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutAddress.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutPickup.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkout.deleteMany({ where: { id: { in: checkoutIds } } });
	if (stationId) await prisma.pickupStation.delete({ where: { id: stationId } });
	await prisma.product.deleteMany({ where: { id: { in: productIds } } });
	await prisma.refreshToken.deleteMany({ where: { userId } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId } });
	await prisma.user.delete({ where: { id: userId } });
	await prisma.$disconnect();
});

describe("Paystack charge.success webhook", () => {
	it("creates exactly one order when Paystack sends the same webhook again", async () => {
		const { product, checkout, reference } = await createPaidCheckout("repeat");

		for (let i = 0; i < 3; i += 1) {
			const res = await sendWebhook(reference);
			expect(res.status).toBe(200);
		}

		const order = await expectSingleOrder(reference, product.id, checkout.id);
		expect(order.userId).toBe(userId);
		// One confirmation email, not one per delivery.
		expect(sent.filter((m) => m.to === customerEmail)).toHaveLength(1);
	});

	it("creates exactly one order when copies of the webhook arrive at the same time", async () => {
		const { product, checkout, reference } = await createPaidCheckout("concurrent");

		const responses = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(reference)));
		// Paystack retries anything that isn't 200, so a lost race must still be acknowledged.
		for (const res of responses) {
			expect(res.status).toBe(200);
		}

		await expectSingleOrder(reference, product.id, checkout.id);
	});

	it("still acknowledges the webhook with one order when the admin notification write fails", async () => {
		const { product, checkout, reference } = await createPaidCheckout("notify-fails");
		const logged = vi.spyOn(logger.errors, "error");
		const emailsBefore = sent.filter((m) => m.to === customerEmail).length;
		failNotifications = true;
		try {
			const res = await sendWebhook(reference);
			expect(res.status).toBe(200);
		} finally {
			failNotifications = false;
		}

		const order = await expectSingleOrder(reference, product.id, checkout.id);
		// The failure is logged with the order id, and the steps around it still ran.
		const messages = logged.mock.calls.map((call) => String(call[0]));
		logged.mockRestore();
		expect(messages.some((m) => m.includes("new order notification") && m.includes(order.id))).toBe(true);
		expect(sent.filter((m) => m.to === customerEmail).length).toBe(emailsBefore + 1);

		// A retry from Paystack is still a no-op.
		expect((await sendWebhook(reference)).status).toBe(200);
		expect(await ordersFor(reference)).toHaveLength(1);
	});

	it("copies the pickup station onto the order, unchanged by a later edit to the station", async () => {
		const station = await prisma.pickupStation.create({
			data: { name: `Webhook park ${stamp}`, address: "2 Park Road, Yaba", state: "LAGOS", city: "Yaba", latitude: 6.51, longitude: 3.37, logisticsName: "Park Logistics", logisticsPhone: "+2348032222222" },
		});
		stationId = station.id;
		const { product, checkout, reference } = await createPaidCheckout("pickup", station.id);

		expect((await sendWebhook(reference)).status).toBe(200);
		const order = await expectSingleOrder(reference, product.id, checkout.id);
		expect(await prisma.orderAddress.count({ where: { orderId: order.id } })).toBe(0);
		const copied = {
			stationId: station.id,
			stationName: station.name,
			stationAddress: "2 Park Road, Yaba",
			state: "LAGOS",
			city: "Yaba",
			latitude: 6.51,
			longitude: 3.37,
			logisticsName: "Park Logistics",
			logisticsPhone: "+2348032222222",
			contactName: "Ada Obi",
			contactPhone: "+2348031234567",
		};
		expect(await prisma.orderPickup.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject(copied);

		await prisma.pickupStation.update({ where: { id: station.id }, data: { name: "Renamed park", address: "Elsewhere", isActive: false } });
		expect(await prisma.orderPickup.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject(copied);

		// The customer's order shows it.
		const login = await request(app).post("/api/user/login").send({ email: customerEmail, password: PASSWORD });
		const shown = await request(app).get(`/api/orders/${order.id}`).set("Authorization", `Bearer ${login.body.accessToken}`);
		expect(shown.status).toBe(200);
		expect(shown.body.pickup).toMatchObject({ station_name: station.name, station_address: "2 Park Road, Yaba", contact_phone: "+2348031234567" });
		expect(shown.body.address).toBeNull();
	});

	it("ignores a webhook with a bad signature", async () => {
		const { product, reference } = await createPaidCheckout("forged");

		const res = await sendWebhook(reference, "0".repeat(128));
		expect(res.status).toBe(400);
		expect(await ordersFor(reference)).toHaveLength(0);
		expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(STOCK);
	});
});
