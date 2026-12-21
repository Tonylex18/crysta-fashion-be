import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { ActivityKind } from "../../generated/prisma/client";
import { COUNT_RETENTION_DAYS, countActivity, getActivityInsights, lagosDate, MIN_SEARCH_COUNT, purgeOldActivityCounts } from "./activity-insights.service";

// Own users, products and a category; their counters are removed afterwards. Search terms are
// letters only (terms with phone-length numbers are never counted).
const stamp = Date.now();
const WORD = `ins${String(stamp).replace(/\d/g, (d) => "abcdefghij"[Number(d)])}`;
const PASSWORD = "Insights-password-123!";
const ORIGIN = "http://localhost:5174";
const ids = { users: [] as string[], products: [] as string[], categories: [] as string[] };
let viewed: string, other: string, category: string;

const user = async (label: string, role: "USER" | "ADMIN") => {
	const hash = hashPassword(PASSWORD);
	const created = await prisma.user.create({
		data: { email: `insights-${label}-${stamp}@example.com`, name: label, password: hash, passwordHash: hash, isEmailVerified: true, role },
	});
	ids.users.push(created.id);
	return created;
};
const counts = (key: string) => prisma.activityDailyCount.findMany({ where: { key } });
const total = async (key: string) => (await counts(key)).reduce((sum, row) => sum + row.count, 0);
const event = (body: object) => request(app).post("/api/activity/events").send(body);

beforeAll(async () => {
	const cat = await prisma.category.create({ data: { name: `Insights ${WORD}`, slug: `insights-${WORD}`, isActive: true } });
	ids.categories.push(cat.id);
	category = cat.id;
	for (const label of ["viewed", "other"]) {
		const product = await prisma.product.create({
			data: { name: `Insights ${label} ${WORD}`, slug: `insights-${label}-${WORD}`, priceKobo: 500_000, price: 5000, stock: 10, categoryId: category },
		});
		ids.products.push(product.id);
	}
	[viewed, other] = ids.products;
});

afterAll(async () => {
	await prisma.activityDailyCount.deleteMany({ where: { key: { in: [...ids.products, category, WORD, `${WORD}rare`, `${WORD}old`] } } });
	await prisma.shopperActivity.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
	await prisma.product.deleteMany({ where: { id: { in: ids.products } } });
	await prisma.category.deleteMany({ where: { id: { in: ids.categories } } });
	await prisma.$disconnect();
});

describe("Lagos day", () => {
	it("a late-evening UTC time already counts on the next Lagos day", () => {
		expect(lagosDate(new Date("2026-12-20T22:59:00Z"))).toBe("2026-12-20");
		expect(lagosDate(new Date("2026-12-20T23:00:00Z"))).toBe("2026-12-21");
	});
});

describe("guest events (POST /api/activity/events)", () => {
	it("counts real products, categories and safe terms, and nothing about the visitor", async () => {
		expect((await event({ kind: "view", id: viewed })).status).toBe(204);
		expect((await event({ kind: "view", id: viewed })).status).toBe(204);
		expect((await event({ kind: "category", id: category })).status).toBe(204);
		expect((await event({ kind: "search", term: `  ${WORD.toUpperCase()} ` })).status).toBe(204);
		expect(await total(viewed)).toBe(2);
		expect(await total(category)).toBe(1);
		expect(await total(WORD)).toBe(1);
		const row = (await counts(viewed))[0];
		expect(Object.keys(row).sort()).toEqual(["count", "day", "key", "kind"]); // no user, session or IP column
	});

	it("does not count personal-looking terms or ids for nothing real, and refuses unknown kinds", async () => {
		const unknown = crypto.randomUUID();
		expect((await event({ kind: "search", term: "me@example.com" })).status).toBe(204);
		expect((await event({ kind: "search", term: "call 08031234567" })).status).toBe(204);
		expect((await event({ kind: "view", id: unknown })).status).toBe(204);
		expect((await event({ kind: "view", id: "not-an-id" })).status).toBe(204);
		// Only the keys sent here: other test files add counters at the same time.
		const sent = ["me@example.com", "call 08031234567", unknown, "not-an-id"];
		expect(await prisma.activityDailyCount.count({ where: { key: { in: sent } } })).toBe(0);
		expect((await event({ kind: "purchase", id: viewed })).status).toBe(400);
	});
});

describe("signed-in activity", () => {
	it("counts each recorded event once, but not again when the device history is merged", async () => {
		const shopper = await user("shopper", "USER");
		const login = await request(app).post("/api/user/login").send({ email: shopper.email, password: PASSWORD });
		const auth = `Bearer ${login.body.accessToken}`;
		const before = await total(other);
		expect((await request(app).post("/api/user/activity/views").set("Authorization", auth).send({ productId: other })).status).toBe(204);
		expect(await total(other)).toBe(before + 1);
		const merge = await request(app)
			.post("/api/user/activity/merge")
			.set("Authorization", auth)
			.send({ views: [{ id: other, at: new Date().toISOString() }] });
		expect(merge.status).toBe(204);
		expect(await total(other)).toBe(before + 1);
	});
});

describe("admin insights (GET /api/admin/insights/activity)", () => {
	it("needs an admin", async () => {
		expect((await request(app).get("/api/admin/insights/activity")).status).toBe(401);
		const shopper = await user("not-admin", "USER");
		const login = await request(app).post("/api/user/login").send({ email: shopper.email, password: PASSWORD });
		expect((await request(app).get("/api/admin/insights/activity").set("Authorization", `Bearer ${login.body.accessToken}`)).status).toBe(403);
	});

	it("returns a daily trend whose totals add up, for 7, 30 or 90 days only", async () => {
		const admin = await user("admin", "ADMIN");
		const login = await request(app).post("/api/admin/admin-login").set("Origin", ORIGIN).send({ email: admin.email, password: PASSWORD });
		const get = (query: string) => request(app).get(`/api/admin/insights/activity${query}`).set("Authorization", `Bearer ${login.body.accessToken}`);

		expect((await get("?days=12")).status).toBe(400);
		const res = await get("?days=7");
		expect(res.status).toBe(200);
		const data = res.body.data;
		expect(data.days).toBe(7);
		expect(data.daily).toHaveLength(7);
		expect(data.to).toBe(lagosDate());
		expect(data.daily[6].day).toBe(lagosDate());
		expect(data.daily[6].views).toBeGreaterThanOrEqual(2); // the guest views above
		expect(data.totals.views).toBe(data.daily.reduce((sum: number, row: { views: number }) => sum + row.views, 0));
		expect(data.minSearchCount).toBe(MIN_SEARCH_COUNT);
		expect((await get("")).body.data.days).toBe(30);
	});
});

// Ranking checks use a day in 2099 that holds nothing else, so other data can't push these out of the top 10.
describe("top lists (an otherwise empty period)", () => {
	const FUTURE = new Date("2099-06-15T12:00:00Z");

	afterAll(async () => {
		await prisma.activityDailyCount.deleteMany({ where: { day: { gte: new Date("2099-01-01T00:00:00Z") } } });
	});

	it(`ranks products, categories and terms; terms used fewer than ${MIN_SEARCH_COUNT} times are left out`, async () => {
		for (let i = 0; i < 3; i++) await countActivity(ActivityKind.VIEW, viewed, FUTURE);
		await countActivity(ActivityKind.VIEW, other, FUTURE);
		await countActivity(ActivityKind.CATEGORY, category, FUTURE);
		for (let i = 0; i < MIN_SEARCH_COUNT; i++) await countActivity(ActivityKind.SEARCH, WORD, FUTURE);
		for (let i = 0; i < MIN_SEARCH_COUNT - 1; i++) await countActivity(ActivityKind.SEARCH, `${WORD}rare`, FUTURE);

		const data = await getActivityInsights(7, FUTURE);
		expect(data.totals).toEqual({ views: 4, searches: MIN_SEARCH_COUNT * 2 - 1, categories: 1 });
		expect(data.topProducts).toEqual([
			{ id: viewed, name: `Insights viewed ${WORD}`, count: 3 },
			{ id: other, name: `Insights other ${WORD}`, count: 1 },
		]);
		expect(data.topCategories).toEqual([{ id: category, name: `Insights ${WORD}`, count: 1 }]);
		expect(data.topSearches).toEqual([{ term: WORD, count: MIN_SEARCH_COUNT }]);
	});

	it("keeps totals of a deleted product, without a name", async () => {
		const gone = await prisma.product.create({ data: { name: `Insights gone ${WORD}`, slug: `insights-gone-${WORD}`, priceKobo: 1, price: 0.01, stock: 1 } });
		const later = new Date("2099-09-15T12:00:00Z");
		await countActivity(ActivityKind.VIEW, gone.id, later);
		await prisma.product.delete({ where: { id: gone.id } });
		expect((await getActivityInsights(7, later)).topProducts).toEqual([{ id: gone.id, name: null, count: 1 }]);
	});
});

describe("clean-up", () => {
	it(`removes totals older than ${COUNT_RETENTION_DAYS} days and keeps newer ones`, async () => {
		const now = new Date();
		const old = new Date(now.getTime() - (COUNT_RETENTION_DAYS + 2) * 24 * 60 * 60 * 1000);
		await countActivity(ActivityKind.SEARCH, `${WORD}old`, old);
		await countActivity(ActivityKind.SEARCH, `${WORD}old`, now);
		await purgeOldActivityCounts(now);
		const left = await counts(`${WORD}old`);
		expect(left).toHaveLength(1);
		expect(left[0].day.toISOString().slice(0, 10)).toBe(lagosDate(now));
	});
});
