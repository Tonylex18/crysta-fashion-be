import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// No FlashSale row is written; the sale exists only in this process when a case sets it.
let activeSale: Record<string, unknown> | null = null;
vi.mock("../flash-sales/flash-sale.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../flash-sales/flash-sale.service")>();
	return { ...actual, getCurrentFlashSale: vi.fn(async () => activeSale) };
});

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { ActivityKind } from "../../generated/prisma/client";
import { HISTORY_DAYS, MAX_ACTIVITY, purgeExpiredShopperActivity } from "./personalisation.service";

// Own shoppers, products and category; all removed afterwards.
const stamp = Date.now();
const TAG = `perso${stamp}`;
const PASSWORD = "Perso-password-123!";
const DAY_MS = 24 * 60 * 60 * 1000;
const ids = { users: [] as string[], products: [] as string[], categories: [] as string[] };

const product = async (label: string, data: { isActive?: boolean; stock?: number; categoryId?: string } = {}) => {
	const created = await prisma.product.create({
		data: { name: `Perso ${label}`, slug: `${TAG}-${label}`, priceKobo: 500_000, price: 5000, stock: data.stock ?? 10, isActive: data.isActive ?? true, categoryId: data.categoryId },
	});
	ids.products.push(created.id);
	return created.id;
};

type Shopper = Awaited<ReturnType<typeof shopper>>;
const shopper = async (consent = false) => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: {
			email: `${TAG}-${ids.users.length}@example.com`, name: "Perso", password: hash, passwordHash: hash, isEmailVerified: true,
			personalisationConsentAt: consent ? new Date() : null,
		},
	});
	ids.users.push(user.id);
	const login = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
	const auth = `Bearer ${login.body.accessToken}`;
	return {
		id: user.id,
		get: (path: string) => request(app).get(path).set("Authorization", auth),
		put: (path: string, body: object) => request(app).put(path).set("Authorization", auth).send(body),
		post: (path: string, body: object) => request(app).post(path).set("Authorization", auth).send(body),
		del: (path: string) => request(app).delete(path).set("Authorization", auth),
	};
};

const rows = (userId: string) =>
	prisma.shopperActivity.findMany({ where: { userId }, orderBy: [{ occurredAt: "desc" }, { id: "asc" }] });
const recentIds = async (s: Shopper) => (await s.get("/api/user/activity/recently-viewed")).body.data.map((p: { id: string }) => p.id);

let shown: string[] = [];
let inactive: string;
let soldOut: string;
let inHiddenCategory: string;

beforeAll(async () => {
	shown = [];
	for (let i = 0; i < MAX_ACTIVITY + 2; i++) shown.push(await product(`p${i}`));
	inactive = await product("inactive", { isActive: false });
	soldOut = await product("sold-out", { stock: 0 });
	const hidden = await prisma.category.create({ data: { name: `Perso hidden ${stamp}`, slug: `${TAG}-hidden`, isActive: false } });
	ids.categories.push(hidden.id);
	inHiddenCategory = await product("in-hidden-category", { categoryId: hidden.id });
});

afterAll(async () => {
	await prisma.shopperActivity.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
	await prisma.product.deleteMany({ where: { id: { in: ids.products } } });
	await prisma.category.deleteMany({ where: { id: { in: ids.categories } } });
	await prisma.$disconnect();
});

describe("personalisation routes need a signed-in shopper", () => {
	it("answers 401 without a token", async () => {
		const checks = [
			request(app).get("/api/user/personalisation"),
			request(app).put("/api/user/personalisation").send({ consent: true }),
			request(app).post("/api/user/activity/views").send({ productId: shown[0] }),
			request(app).post("/api/user/activity/merge").send({ views: [] }),
			request(app).get("/api/user/activity/recently-viewed"),
			request(app).delete("/api/user/activity"),
		];
		for (const res of await Promise.all(checks)) expect(res.status).toBe(401);
	});
});

describe("server-side consent check", () => {
	it("stores nothing without consent and returns an empty list", async () => {
		const s = await shopper(false);
		const view = await s.post("/api/user/activity/views", { productId: shown[0] });
		expect(view.status).toBe(403);
		expect(view.body.message).toBe("Turn on personalisation to keep a history.");
		const merge = await s.post("/api/user/activity/merge", { views: [{ id: shown[1], at: new Date().toISOString() }] });
		expect(merge.status).toBe(403);
		expect(await rows(s.id)).toHaveLength(0);
		expect(await recentIds(s)).toEqual([]);
	});

	it("turns consent on and off; off deletes the history", async () => {
		const s = await shopper(false);
		expect((await s.put("/api/user/personalisation", { consent: "yes" })).status).toBe(400);
		const on = await s.put("/api/user/personalisation", { consent: true });
		expect(on.status).toBe(200);
		expect(on.body.data.consent).toBe(true);
		expect((await s.get("/api/user/personalisation")).body.data.consent).toBe(true);

		await s.post("/api/user/activity/views", { productId: shown[0] });
		expect(await rows(s.id)).toHaveLength(1);

		const off = await s.put("/api/user/personalisation", { consent: false });
		expect(off.body.data).toMatchObject({ consent: false, consentedAt: null });
		expect(await rows(s.id)).toHaveLength(0);
		expect((await s.post("/api/user/activity/views", { productId: shown[0] })).status).toBe(403);
	});

	it("tells a withdrawal apart from never asked, and turning it on again clears the withdrawal", async () => {
		const s = await shopper(false);
		const never = (await s.get("/api/user/personalisation")).body.data;
		expect(never).toEqual({ consent: false, consentedAt: null, withdrawnAt: null });

		await s.put("/api/user/personalisation", { consent: true });
		const before = Date.now();
		await s.put("/api/user/personalisation", { consent: false });
		const withdrawn = (await s.get("/api/user/personalisation")).body.data;
		expect(withdrawn.consent).toBe(false);
		expect(withdrawn.consentedAt).toBeNull();
		expect(new Date(withdrawn.withdrawnAt).getTime()).toBeGreaterThanOrEqual(before - 1000);

		const again = (await s.put("/api/user/personalisation", { consent: true })).body.data;
		expect(again.consent).toBe(true);
		expect(again.withdrawnAt).toBeNull();
		expect(new Date(again.consentedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
	});
});

describe("recording views", () => {
	it("records a view once, moves it to the front when seen again, and ignores unknown products", async () => {
		const s = await shopper(true);
		expect((await s.post("/api/user/activity/views", { productId: shown[0] })).status).toBe(204);
		expect((await s.post("/api/user/activity/views", { productId: shown[1] })).status).toBe(204);
		expect((await s.post("/api/user/activity/views", { productId: shown[0] })).status).toBe(204);
		expect((await s.post("/api/user/activity/views", { productId: crypto.randomUUID() })).status).toBe(204);
		expect((await s.post("/api/user/activity/views", { productId: "not-a-uuid" })).status).toBe(400);
		expect((await rows(s.id)).map((r) => r.productId)).toEqual([shown[0], shown[1]]);
	});

	it(`keeps only the newest ${MAX_ACTIVITY} views`, async () => {
		const s = await shopper(true);
		for (const id of shown) await s.post("/api/user/activity/views", { productId: id });
		const kept = (await rows(s.id)).map((r) => r.productId);
		expect(kept).toHaveLength(MAX_ACTIVITY);
		expect(kept).toEqual([...shown].reverse().slice(0, MAX_ACTIVITY));
	});
});

describe("merging this device's history on sign-in", () => {
	it("keeps the newer time, clamps future times, and drops old or invalid entries", async () => {
		const s = await shopper(true);
		const now = Date.now();
		await prisma.shopperActivity.createMany({
			data: [
				{ userId: s.id, kind: ActivityKind.VIEW, productId: shown[0], occurredAt: new Date(now - 5 * DAY_MS) },
				{ userId: s.id, kind: ActivityKind.VIEW, productId: shown[1], occurredAt: new Date(now - 1 * DAY_MS) },
			],
		});
		const res = await s.post("/api/user/activity/merge", {
			views: [
				{ id: shown[0], at: new Date(now - 2 * DAY_MS).toISOString() }, // newer than stored: wins
				{ id: shown[1], at: new Date(now - 3 * DAY_MS).toISOString() }, // older than stored: ignored
				{ id: shown[2], at: new Date(now + 365 * DAY_MS).toISOString() }, // future: becomes now
				{ id: shown[3], at: new Date(now - (HISTORY_DAYS + 1) * DAY_MS).toISOString() }, // too old: dropped
				{ id: "not-a-uuid", at: new Date(now).toISOString() },
				{ id: crypto.randomUUID(), at: new Date(now).toISOString() }, // no such product
			],
		});
		expect(res.status).toBe(204);
		const after = await rows(s.id);
		expect(after.map((r) => r.productId)).toEqual([shown[2], shown[1], shown[0]]);
		expect(after[0].occurredAt.getTime()).toBeLessThanOrEqual(Date.now());
		expect(after[1].occurredAt.getTime()).toBe(now - 1 * DAY_MS);
		expect(after[2].occurredAt.getTime()).toBe(now - 2 * DAY_MS);
	});

	it(`refuses more than ${MAX_ACTIVITY} entries and keeps the cap after merging`, async () => {
		const s = await shopper(true);
		const tooMany = shown.slice(0, MAX_ACTIVITY + 1).map((id) => ({ id, at: new Date().toISOString() }));
		expect((await s.post("/api/user/activity/merge", { views: tooMany })).status).toBe(400);
		expect((await s.post("/api/user/activity/merge", { views: "nope" })).status).toBe(400);

		for (const id of shown.slice(MAX_ACTIVITY - 5)) await s.post("/api/user/activity/views", { productId: id }); // 7 recent
		const older = shown.slice(0, MAX_ACTIVITY).map((id, i) => ({ id, at: new Date(Date.now() - (i + 10) * 60_000).toISOString() }));
		expect((await s.post("/api/user/activity/merge", { views: older })).status).toBe(204);
		expect(await rows(s.id)).toHaveLength(MAX_ACTIVITY);
	});
});

describe("GET /api/user/activity/recently-viewed", () => {
	it("returns visible, in-stock products only, newest first, with checkout pricing", async () => {
		const s = await shopper(true);
		for (const id of [shown[0], inactive, soldOut, inHiddenCategory, shown[1]]) {
			await s.post("/api/user/activity/views", { productId: id });
		}
		activeSale = { id: "test-sale", title: "Perso sale", discountPercentage: 20, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60_000), isEnabled: true, createdAt: new Date(), updatedAt: new Date() };
		try {
			const res = await s.get("/api/user/activity/recently-viewed");
			expect(res.status).toBe(200);
			expect(res.body.data.map((p: { id: string }) => p.id)).toEqual([shown[1], shown[0]]);
			expect(res.body.data[0].display_price_kobo).toBe(400_000);
		} finally {
			activeSale = null;
		}
	});
});

describe("expiry and the daily clean-up job", () => {
	it(`hides views older than ${HISTORY_DAYS} days and the clean-up deletes them`, async () => {
		const s = await shopper(true);
		const now = Date.now();
		await prisma.shopperActivity.createMany({
			data: [
				{ userId: s.id, kind: ActivityKind.VIEW, productId: shown[0], occurredAt: new Date(now - (HISTORY_DAYS + 1) * DAY_MS) },
				{ userId: s.id, kind: ActivityKind.VIEW, productId: shown[1], occurredAt: new Date(now - 1 * DAY_MS) },
			],
		});
		expect(await recentIds(s)).toEqual([shown[1]]);

		await purgeExpiredShopperActivity();
		expect((await rows(s.id)).map((r) => r.productId)).toEqual([shown[1]]);
	});

	it("the clean-up deletes history of a shopper without consent and leaves others alone", async () => {
		const withConsent = await shopper(true);
		const without = await shopper(false);
		const at = new Date();
		await prisma.shopperActivity.createMany({
			data: [
				{ userId: withConsent.id, kind: ActivityKind.VIEW, productId: shown[0], occurredAt: at },
				{ userId: without.id, kind: ActivityKind.VIEW, productId: shown[0], occurredAt: at }, // e.g. slipped in during a withdrawal
			],
		});
		await purgeExpiredShopperActivity();
		expect(await rows(withConsent.id)).toHaveLength(1);
		expect(await rows(without.id)).toHaveLength(0);
	});
});

describe("clearing and deleting", () => {
	it("clear history removes only the shopper's own rows and keeps consent on", async () => {
		const a = await shopper(true);
		const b = await shopper(true);
		await a.post("/api/user/activity/views", { productId: shown[0] });
		await b.post("/api/user/activity/views", { productId: shown[0] });
		const res = await a.del("/api/user/activity");
		expect(res.status).toBe(200);
		expect(await rows(a.id)).toHaveLength(0);
		expect(await rows(b.id)).toHaveLength(1);
		expect((await a.get("/api/user/personalisation")).body.data.consent).toBe(true);
	});

	it("deleting the account or the product removes the history with it", async () => {
		const s = await shopper(true);
		const extra = await product("extra");
		await s.post("/api/user/activity/views", { productId: shown[0] });
		await s.post("/api/user/activity/views", { productId: extra });
		await prisma.product.delete({ where: { id: extra } });
		expect((await rows(s.id)).map((r) => r.productId)).toEqual([shown[0]]);
		await prisma.user.delete({ where: { id: s.id } });
		expect(await rows(s.id)).toHaveLength(0);
	});
});
