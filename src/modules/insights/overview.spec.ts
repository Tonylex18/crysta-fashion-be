import "dotenv/config";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { strFromU8, unzipSync } from "fflate";

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { adminSignIn, confirmPassword, expirePasswordCheck } from "../../test-utils/admin-session";
import { lagosDate } from "./activity-insights.service";
import { buildXlsx, exportFileName, safeText } from "./export.service";
import { exportOrders, getOverview, parseRange } from "./overview.service";

// Fixtures live in March 2099 (current period 1-7 March, previous 22-28 February) so other data in
// the dev database can't change the figures. "Needs attention" fixtures are dated January 2000, so
// they are the oldest orders and come first in those lists.

const stamp = Date.now();
const PASSWORD = "Overview-password-123!";
const RANGE = { from: "2099-03-01", to: "2099-03-07" };
const userIds: string[] = [];
const productIds: string[] = [];
const categoryIds: string[] = [];
const orderIds: string[] = [];
const savedKey = process.env.PAYSTACK_SECRET_KEY;
let seq = 0;

const createUser = async (role: "USER" | "ADMIN", createdAt = new Date("2000-01-01T00:00:00Z"), isEmailVerified = true) => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `overview-${stamp}-${seq++}@example.com`, name: `Overview ${role} ${seq}`, password: hash, passwordHash: hash, role, isEmailVerified, createdAt },
	});
	userIds.push(user.id);
	return user;
};

type Item = { productId: string | null; name: string; priceKobo: number; quantity: number };
type OrderSpec = {
	userId: string;
	at: string;
	status?: "PENDING_FULFILLMENT" | "PROCESSING" | "SHIPPED" | "DELIVERED" | "CANCELLED";
	payment?: "SUCCESS" | "PENDING" | "REFUNDED" | "REFUND_FAILED" | null;
	items?: Item[];
	totalKobo?: number;
	refundKobo?: number;
	testMode?: boolean;
};

const createOrder = async (spec: OrderSpec) => {
	const reference = `overview-${stamp}-${seq++}`;
	const items = spec.items ?? [];
	const itemsKobo = items.reduce((sum, item) => sum + item.priceKobo * item.quantity, 0);
	const order = await prisma.order.create({
		data: {
			userId: spec.userId,
			status: spec.status ?? "PENDING_FULFILLMENT",
			createdAt: new Date(spec.at),
			items: { create: items.map((item) => ({ ...item, weightGrams: 100 })) },
			...(spec.totalKobo !== undefined && {
				totals: {
					create: {
						itemsSubtotalKobo: itemsKobo,
						discountsTotalKobo: 0,
						shippingFeeKobo: spec.totalKobo - itemsKobo,
						taxKobo: 0,
						grandTotalKobo: spec.totalKobo,
					},
				},
			}),
			...(spec.payment && { payment: { create: { provider: "PAYSTACK", reference, status: spec.payment } } }),
			...(spec.refundKobo && { refunds: { create: { paymentReference: reference, amountKobo: spec.refundKobo, status: "SUCCESS" } } }),
		},
	});
	orderIds.push(order.id);
	// The Paystack record of the charge: domain "test" for a test-key payment.
	await prisma.payment.create({
		data: {
			userId: spec.userId,
			orderId: order.id,
			email: "payer@example.com",
			amountKobo: spec.totalKobo ?? 0,
			reference: `${reference}-pay`,
			status: "SUCCESS",
			paystackResponse: { domain: spec.testMode ? "test" : "live" },
		},
	});
	return order;
};

let adminToken = "";
let customerToken = "";
let p1: { id: string };
let p2: { id: string };
let lowStock: { id: string };
let inactiveLow: { id: string };
let catA: { id: string; name: string };
let catB: { id: string; name: string };
const ids: Record<string, string> = {};

beforeAll(async () => {
	catA = await prisma.category.create({ data: { name: `Overview Dresses ${stamp}`, slug: `overview-dresses-${stamp}` } });
	catB = await prisma.category.create({ data: { name: `Overview Bags ${stamp}`, slug: `overview-bags-${stamp}` } });
	categoryIds.push(catA.id, catB.id);
	const product = async (name: string, data: { categoryId?: string; stock?: number; isActive?: boolean }) => {
		const created = await prisma.product.create({ data: { name, slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}-${seq++}`, priceKobo: 10_000, stock: 50, ...data } });
		productIds.push(created.id);
		return created;
	};
	p1 = await product(`Overview Dress ${stamp}`, { categoryId: catA.id });
	p2 = await product(`Overview Bag ${stamp}`, { categoryId: catB.id });
	// "!" sorts before letters, so among products with no stock this one comes first.
	lowStock = await product(`!Overview low stock ${stamp}`, { stock: 0 });
	inactiveLow = await product(`!Overview hidden low stock ${stamp}`, { stock: 0, isActive: false });

	const buyer = await createUser("USER");
	const dress = (quantity: number, priceKobo = 10_000): Item => ({ productId: p1.id, name: "Dress at order time", priceKobo, quantity });
	const bag = (quantity: number, priceKobo: number): Item => ({ productId: p2.id, name: "Bag at order time", priceKobo, quantity });

	// Current period sales: A 30,000 + B 12,000 + F (11,000 - 2,000 refunded) + I 4,000 = 55,000 over 4 orders.
	ids.A = (await createOrder({ userId: buyer.id, at: "2099-03-02T10:00:00Z", status: "DELIVERED", payment: "SUCCESS", items: [dress(2), bag(1, 5_000)], totalKobo: 30_000 })).id;
	// 22:30 UTC on 7 March is 23:30 in Lagos: still 7 March.
	ids.B = (await createOrder({ userId: buyer.id, at: "2099-03-07T22:30:00Z", payment: "SUCCESS", items: [dress(1)], totalKobo: 12_000 })).id;
	ids.C = (await createOrder({ userId: buyer.id, at: "2099-03-03T10:00:00Z", status: "CANCELLED", payment: "REFUNDED", items: [dress(9)], totalKobo: 90_000, refundKobo: 90_000 })).id;
	ids.D = (await createOrder({ userId: buyer.id, at: "2099-03-04T10:00:00Z", payment: "PENDING", items: [dress(7)], totalKobo: 70_000 })).id;
	// 23:30 UTC on 7 March is 00:30 on 8 March in Lagos: outside the range.
	ids.E = (await createOrder({ userId: buyer.id, at: "2099-03-07T23:30:00Z", status: "DELIVERED", payment: "SUCCESS", items: [dress(1)], totalKobo: 60_000 })).id;
	// A deleted product keeps its order-time name.
	ids.F = (await createOrder({
		userId: buyer.id,
		at: "2099-03-06T12:00:00Z",
		status: "DELIVERED",
		payment: "REFUNDED",
		items: [bag(1, 8_000), { productId: null, name: `Old scarf ${stamp}`, priceKobo: 1_000, quantity: 3 }],
		totalKobo: 11_000,
		refundKobo: 2_000,
	})).id;
	ids.G = (await createOrder({ userId: buyer.id, at: "2099-03-05T10:00:00Z", status: "DELIVERED", payment: "SUCCESS", items: [dress(5)], totalKobo: 50_000, testMode: true })).id;
	// 23:30 UTC on 28 February is 00:30 on 1 March in Lagos: inside the range.
	ids.I = (await createOrder({ userId: buyer.id, at: "2099-02-28T23:30:00Z", status: "DELIVERED", payment: "SUCCESS", items: [dress(1, 4_000)], totalKobo: 4_000 })).id;
	// Previous period: one sale of 20,000.
	ids.J = (await createOrder({ userId: buyer.id, at: "2099-02-25T10:00:00Z", status: "DELIVERED", payment: "SUCCESS", items: [bag(1, 20_000)], totalKobo: 20_000 })).id;

	// New customers: two verified in the period (an unverified sign-up doesn't count), one before.
	await createUser("USER", new Date("2099-03-03T10:00:00Z"));
	await createUser("USER", new Date("2099-03-05T10:00:00Z"));
	await createUser("USER", new Date("2099-03-05T11:00:00Z"), false);
	await createUser("USER", new Date("2099-02-26T10:00:00Z"));

	// Needs attention, oldest of all.
	ids.K = (await createOrder({ userId: buyer.id, at: "2000-01-01T10:00:00Z", payment: "SUCCESS", items: [dress(1)], totalKobo: 10_000 })).id;
	ids.L = (await createOrder({ userId: buyer.id, at: "2000-01-02T10:00:00Z", status: "PROCESSING", payment: null, items: [dress(1)], totalKobo: 10_000 })).id;
	ids.M = (await createOrder({ userId: buyer.id, at: "2000-01-03T10:00:00Z", status: "CANCELLED", payment: "REFUND_FAILED", items: [dress(1)], totalKobo: 10_000 })).id;

	const admin = await createUser("ADMIN");
	const login = await adminSignIn(app, admin.email, PASSWORD);
	expect(login.status).toBe(200);
	adminToken = login.body.accessToken;
	const customer = await request(app).post("/api/user/login").send({ email: buyer.email, password: PASSWORD });
	customerToken = customer.body.accessToken;
});

afterEach(() => {
	process.env.PAYSTACK_SECRET_KEY = "sk_live_overview_fixture";
});

afterAll(async () => {
	if (savedKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
	else process.env.PAYSTACK_SECRET_KEY = savedKey;
	await prisma.payment.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.refund.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderPayment.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderTotals.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
	await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
	await prisma.product.deleteMany({ where: { id: { in: productIds } } });
	await prisma.category.deleteMany({ where: { id: { in: categoryIds } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.adminRecoveryCode.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

const live = () => {
	process.env.PAYSTACK_SECRET_KEY = "sk_live_overview_fixture";
	return getOverview(parseRange(RANGE.from, RANGE.to));
};

describe("dashboard overview figures", () => {
	it("counts paid, non-cancelled, non-test sales by Lagos day, net of refunds, against the previous period", async () => {
		const o = await live();
		expect(o.range).toEqual({ ...RANGE, days: 7 });
		expect(o.previousRange).toEqual({ from: "2099-02-22", to: "2099-02-28", days: 7 });
		expect(o.includesTestPayments).toBe(false);
		expect(o.kpis.revenueKobo).toEqual({ value: 55_000, previous: 20_000, changePct: 175 });
		expect(o.kpis.orders).toEqual({ value: 4, previous: 1, changePct: 300 });
		expect(o.kpis.averageOrderValueKobo).toEqual({ value: 13_750, previous: 20_000, changePct: -31.2 });
		expect(o.kpis.newCustomers).toEqual({ value: 2, previous: 1, changePct: 100 });
	});

	it("gives every day of the range, with Lagos midnight as the boundary", async () => {
		const o = await live();
		expect(o.daily.map((d) => d.day)).toEqual(["2099-03-01", "2099-03-02", "2099-03-03", "2099-03-04", "2099-03-05", "2099-03-06", "2099-03-07"]);
		expect(o.daily.map((d) => [d.orders, d.revenueKobo])).toEqual([
			[1, 4_000],
			[1, 30_000],
			[0, 0],
			[0, 0],
			[0, 0],
			[1, 9_000],
			[1, 12_000],
		]);
	});

	it("counts every order placed in the range by status, paid or not, but not test orders or other days", async () => {
		const o = await live();
		expect(o.ordersByStatus).toEqual([
			{ status: "PENDING_FULFILLMENT", count: 2 },
			{ status: "PROCESSING", count: 0 },
			{ status: "SHIPPED", count: 0 },
			{ status: "DELIVERED", count: 3 },
			{ status: "CANCELLED", count: 1 },
		]);
	});

	it("splits item sales by category and ranks the top products both ways, keeping deleted products' names", async () => {
		const o = await live();
		expect(o.revenueByCategory).toEqual([
			{ categoryId: catA.id, name: catA.name, units: 4, revenueKobo: 34_000 },
			{ categoryId: catB.id, name: catB.name, units: 2, revenueKobo: 13_000 },
			{ categoryId: null, name: "Uncategorised", units: 3, revenueKobo: 3_000 },
		]);
		const names = (list: Array<{ name: string }>) => list.map((p) => p.name);
		expect(names(o.topProducts.byUnits)).toEqual([`Overview Dress ${stamp}`, `Old scarf ${stamp}`, `Overview Bag ${stamp}`]);
		expect(names(o.topProducts.byRevenue)).toEqual([`Overview Dress ${stamp}`, `Overview Bag ${stamp}`, `Old scarf ${stamp}`]);
		expect(o.topProducts.byUnits[0]).toMatchObject({ productId: p1.id, units: 4, revenueKobo: 34_000 });
		expect(o.topProducts.byUnits[1]).toMatchObject({ productId: null, units: 3, revenueKobo: 3_000 });
	});

	it("lists recent orders of the range, newest first, with real item counts and totals", async () => {
		const o = await live();
		expect(o.recentOrders.map((r) => r.id)).toEqual([ids.B, ids.F, ids.D, ids.C, ids.A, ids.I]);
		const a = o.recentOrders.find((r) => r.id === ids.A)!;
		expect(a).toMatchObject({ itemCount: 3, totalKobo: 30_000, paid: true, status: "DELIVERED", paymentStatus: "SUCCESS" });
		expect(o.recentOrders.find((r) => r.id === ids.F)).toMatchObject({ itemCount: 4, totalKobo: 11_000, paid: true });
		expect(o.recentOrders.find((r) => r.id === ids.D)).toMatchObject({ itemCount: 7, totalKobo: 70_000, paid: false });
	});

	it("includes test-mode orders only while the server itself uses a Paystack test key", async () => {
		process.env.PAYSTACK_SECRET_KEY = "sk_test_overview_fixture";
		const o = await getOverview(parseRange(RANGE.from, RANGE.to));
		expect(o.includesTestPayments).toBe(true);
		expect(o.kpis.revenueKobo.value).toBe(105_000);
		expect(o.kpis.orders.value).toBe(5);
		expect(o.recentOrders.map((r) => r.id)).toContain(ids.G);
		expect((await live()).recentOrders.map((r) => r.id)).not.toContain(ids.G);
	});

	it("lists what needs attention now, oldest first: paid but not started, unpaid, failed refunds", async () => {
		const o = await live();
		expect(o.needsAttention.toFulfil.orders[0].id).toBe(ids.K);
		expect(o.needsAttention.awaitingPayment.orders[0].id).toBe(ids.L);
		expect(o.needsAttention.awaitingPayment.orders.map((r) => r.id)).toContain(ids.D);
		expect(o.needsAttention.refundProblems.orders[0].id).toBe(ids.M);
		for (const list of Object.values(o.needsAttention)) {
			expect(list.count).toBeGreaterThanOrEqual(list.orders.length);
			expect(list.orders.map((r) => r.id)).not.toContain(ids.G);
		}
		// Cancelled orders aren't "awaiting payment"; paid ones aren't either.
		expect(o.needsAttention.awaitingPayment.orders.map((r) => r.id)).not.toContain(ids.A);
	});

	it("lists active products at or below the low-stock line, emptiest first", async () => {
		const o = await live();
		expect(o.lowStock.threshold).toBe(5);
		const listed = o.lowStock.products.map((p) => p.id);
		expect(listed[0]).toBe(lowStock.id);
		expect(listed).not.toContain(inactiveLow.id);
		expect(o.lowStock.products.every((p) => p.stock <= 5)).toBe(true);
	});
});

describe("GET /api/admin/insights/overview", () => {
	const get = (query: Record<string, string>, token = adminToken) =>
		request(app).get("/api/admin/insights/overview").query(query).set("Authorization", `Bearer ${token}`);

	it("returns the overview to an admin", async () => {
		const res = await get(RANGE);
		expect(res.status).toBe(200);
		expect(res.body.data.kpis.revenueKobo.value).toBe(55_000);
		expect(res.body.data.timezone).toBe("Africa/Lagos");
	});

	it("defaults to the last 30 Lagos days and checks the dates", async () => {
		const res = await get({});
		expect(res.status).toBe(200);
		expect(res.body.data.range).toMatchObject({ to: lagosDate(), days: 30 });

		for (const query of [{ from: "2099-3-1", to: "2099-03-07" }, { from: "2099-02-30", to: "2099-03-07" }, { from: "2099-03-07", to: "2099-03-01" }, { from: "2097-01-01", to: "2099-03-07" }]) {
			const bad = await get(query);
			expect(bad.status).toBe(400);
			expect(bad.body.message).toBeTruthy();
		}
		expect((await get({ from: "2099-03-07" })).body.data.range).toEqual({ from: "2099-03-07", to: "2099-03-07", days: 1 });
	});

	it("is for admins only, and needs a recent password check", async () => {
		expect((await request(app).get("/api/admin/insights/overview")).status).toBe(401);
		expect((await get(RANGE, customerToken)).status).toBe(403);
		await expirePasswordCheck(adminToken);
		const stale = await get(RANGE);
		expect(stale.status).toBe(403);
		expect(stale.body.code).toBe("REAUTH_REQUIRED");
	});
});

// --- Export -------------------------------------------------------------------------------

/** The XML files inside an .xlsx (a zip), by path. */
const unzipXlsx = (file: Buffer) => Object.fromEntries(Object.entries(unzipSync(new Uint8Array(file))).map(([path, data]) => [path, strFromU8(data)]));
/** Supertest parser that keeps a binary body as a Buffer (the response is a Node stream at run time). */
const binary = (res: unknown, done: (error: Error | null, body: Buffer) => void) => {
	const stream = res as NodeJS.ReadableStream;
	const chunks: Buffer[] = [];
	stream.on("data", (chunk: Buffer) => chunks.push(chunk));
	stream.on("end", () => done(null, Buffer.concat(chunks)));
};
/** Excel's serial number for a Lagos wall-clock time given as UTC fields. */
const excelSerial = (utc: number) => (utc - Date.UTC(1899, 11, 30)) / 86_400_000;

describe("dashboard export contents", () => {
	it("lists every order of the range oldest first, paid or not, without test orders, with refunds", async () => {
		process.env.PAYSTACK_SECRET_KEY = "sk_live_overview_fixture";
		const { orders, truncated } = await exportOrders(parseRange(RANGE.from, RANGE.to));
		expect(truncated).toBe(false);
		expect(orders.map((o) => o.id)).toEqual([ids.I, ids.A, ids.C, ids.D, ids.F, ids.B]);
		expect(orders.find((o) => o.id === ids.F)).toMatchObject({ status: "DELIVERED", paymentStatus: "REFUNDED", itemCount: 4, totalKobo: 11_000, refundedKobo: 2_000 });
		expect(orders.find((o) => o.id === ids.D)).toMatchObject({ paymentStatus: "PENDING", refundedKobo: 0 });
		// No customer details at all, not even the user id.
		expect(Object.keys(orders[0]).sort()).toEqual(["createdAt", "id", "itemCount", "paymentStatus", "refundedKobo", "status", "totalKobo"]);
	});

	it("keeps text that looks like a formula as text, and writes no formulas", async () => {
		expect(["=1+1", "+234", "-5", "@SUM(A1)", "\t=x", "\r=x", "Dress", "a=b", ""].map(safeText)).toEqual(["'=1+1", "'+234", "'-5", "'@SUM(A1)", "'\t=x", "'\r=x", "Dress", "a=b", ""]);
		const overview = await live();
		const evil = '=HYPERLINK("http://example.com","click")';
		const report = {
			overview: {
				...overview,
				revenueByCategory: [{ categoryId: null, name: evil, units: 1, revenueKobo: 100 }],
				topProducts: { byUnits: [{ productId: null, name: "@SUM(A1:A9)", units: 1, revenueKobo: 100 }], byRevenue: [{ productId: null, name: "+2348000000000", units: 1, revenueKobo: 100 }] },
			},
			orders: [],
			truncated: false,
			generatedAt: new Date(),
		};
		const files = unzipXlsx(await buildXlsx(report));
		const strings = files["xl/sharedStrings.xml"];
		expect(strings).toMatch(/('|&apos;|&#39;)=HYPERLINK\(/);
		expect(strings).toMatch(/('|&apos;|&#39;)@SUM\(A1:A9\)/);
		expect(strings).toMatch(/('|&apos;|&#39;)\+2348000000000/);
		expect(strings).not.toMatch(/<t[^>]*>=HYPERLINK/);
		for (const [path, xml] of Object.entries(files)) if (path.startsWith("xl/worksheets/")) expect(xml).not.toContain("<f>");
	});

	it("names the file after the range", () => {
		expect(exportFileName({ from: "2099-03-01", to: "2099-03-07", days: 7 }, "xlsx")).toBe("enewa_collection-sales-2099-03-01-to-2099-03-07.xlsx");
		expect(exportFileName({ from: "2099-03-07", to: "2099-03-07", days: 1 }, "pdf")).toBe("enewa_collection-sales-2099-03-07.pdf");
	});
});

describe("GET /api/admin/insights/export", () => {
	const get = (query: Record<string, string>, token = adminToken) =>
		request(app).get("/api/admin/insights/export").query(query).set("Authorization", `Bearer ${token}`).buffer(true).parse(binary);

	beforeAll(async () => {
		// The overview tests above end by expiring this session's password check.
		expect((await confirmPassword(app, adminToken, PASSWORD)).status).toBe(200);
	});

	it("downloads an Excel workbook named after the range, with every sheet and no customer details", async () => {
		const res = await get({ ...RANGE, format: "xlsx" });
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toContain("spreadsheetml.sheet");
		expect(res.headers["content-disposition"]).toBe('attachment; filename="enewa_collection-sales-2099-03-01-to-2099-03-07.xlsx"');
		expect(res.headers["cache-control"]).toBe("no-store");

		const files = unzipXlsx(res.body as Buffer);
		const sheetNames = [...files["xl/workbook.xml"].matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((m) => m[1]);
		expect(sheetNames).toEqual(["Summary", "Sales per day", "Orders by status", "Categories", "Top products by units", "Top products by sales", "Orders"]);
		const all = Object.values(files).join("\n");
		expect(all).toContain(`#${ids.A.slice(-8).toUpperCase()}`);
		expect(all).not.toContain(`#${ids.G.slice(-8).toUpperCase()}`); // test-mode order, live key
		expect(all).not.toContain(`#${ids.E.slice(-8).toUpperCase()}`); // 8 March in Lagos

		const people = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { email: true, name: true } });
		for (const person of people) {
			expect(all).not.toContain(person.email);
			if (person.name) expect(all).not.toContain(person.name);
		}

		// The first order (I) was placed at 23:30 UTC on 28 Feb = 00:30 on 1 March in Lagos.
		const orders = files["xl/worksheets/sheet7.xml"];
		const placed = Number(orders.match(/<c r="B2"[^>]*><v>([^<]+)<\/v>/)?.[1]);
		expect(placed).toBeCloseTo(excelSerial(Date.UTC(2099, 2, 1, 0, 30)), 6);
		// Revenue on the summary is in naira: 55,000 kobo = 550.
		expect(files["xl/worksheets/sheet1.xml"]).toMatch(/<v>550<\/v>/);
	});

	it("downloads a PDF named after the range", async () => {
		const res = await get({ ...RANGE, format: "pdf" });
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toBe("application/pdf");
		expect(res.headers["content-disposition"]).toBe('attachment; filename="enewa_collection-sales-2099-03-01-to-2099-03-07.pdf"');
		const body = res.body as Buffer;
		expect(body.subarray(0, 5).toString()).toBe("%PDF-");
	});

	it("checks the format and the dates", async () => {
		expect((await get({ ...RANGE })).status).toBe(400);
		expect((await get({ ...RANGE, format: "csv" })).status).toBe(400);
		expect((await get({ from: "2099-03-07", to: "2099-03-01", format: "pdf" })).status).toBe(400);
		expect((await get({ from: "2097-01-01", to: "2099-03-07", format: "xlsx" })).status).toBe(400);
	});

	it("is for admins only, and needs a recent password check", async () => {
		expect((await request(app).get("/api/admin/insights/export").query({ ...RANGE, format: "xlsx" })).status).toBe(401);
		expect((await get({ ...RANGE, format: "xlsx" }, customerToken)).status).toBe(403);
		await expirePasswordCheck(adminToken);
		const stale = await request(app).get("/api/admin/insights/export").query({ ...RANGE, format: "xlsx" }).set("Authorization", `Bearer ${adminToken}`);
		expect(stale.status).toBe(403);
		expect(stale.body.code).toBe("REAUTH_REQUIRED");
	});
});
