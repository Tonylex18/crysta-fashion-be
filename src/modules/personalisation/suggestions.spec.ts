import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// No FlashSale row is written; no sale runs in these cases.
vi.mock("../flash-sales/flash-sale.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../flash-sales/flash-sale.service")>();
	return { ...actual, getCurrentFlashSale: vi.fn(async () => null) };
});

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import logger from "../../utils/logging";
import { hashPassword } from "../../utils/password.util";
import { MAX_ACTIVITY, cleanSearchTerm } from "./personalisation.service";
import { logSafeFailure } from "./safe-log";

// Own shoppers, categories and products; all removed afterwards. The token is letters only:
// search terms with phone-length numbers are never stored, so a numeric stamp would be dropped.
const stamp = Date.now();
const WORD = `q${String(stamp).replace(/\d/g, (d) => "abcdefghij"[Number(d)])}`;
const PASSWORD = "Sugg-password-123!";
const ids = { users: [] as string[], products: [] as string[], categories: [] as string[], orders: [] as string[] };

const category = async (label: string, isActive = true) => {
	const created = await prisma.category.create({ data: { name: `Sugg ${label} ${WORD}`, slug: `sugg-${label}-${WORD}`, isActive } });
	ids.categories.push(created.id);
	return created.id;
};

const product = async (label: string, data: { categoryId?: string; isActive?: boolean; stock?: number; rating?: number; tags?: string[]; name?: string } = {}) => {
	const created = await prisma.product.create({
		data: {
			name: data.name ?? `Sugg ${label}`,
			slug: `sugg-${label}-${WORD}`,
			priceKobo: 500_000,
			price: 5000,
			stock: data.stock ?? 10,
			isActive: data.isActive ?? true,
			categoryId: data.categoryId,
			ratingAverage: data.rating ?? 0,
			ratingCount: data.rating ? 10 : 0,
			tags: data.tags ?? [],
		},
	});
	ids.products.push(created.id);
	return created.id;
};

const shopper = async () => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: {
			email: `sugg-${WORD}-${ids.users.length}@example.com`, name: "Sugg", password: hash, passwordHash: hash, isEmailVerified: true,
		},
	});
	ids.users.push(user.id);
	const login = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
	const auth = `Bearer ${login.body.accessToken}`;
	return {
		id: user.id,
		get: (path: string) => request(app).get(path).set("Authorization", auth),
		post: (path: string, body: object) => request(app).post(path).set("Authorization", auth).send(body),
	};
};

const idsOf = (res: request.Response) => res.body.data.map((p: { id: string }) => p.id) as string[];
const stored = async (userId: string, kind: "SEARCH" | "CATEGORY") =>
	(await prisma.shopperActivity.findMany({ where: { userId, kind }, orderBy: { occurredAt: "desc" } })).map((r) => r.term ?? r.categoryId);

// Fixtures
let shoes: string, bags: string, hiddenCat: string;
let byName: string, byTag: string, inShoesTop: string, inShoesLow: string, inBags: string;
let hiddenProduct: string, soldOut: string, inHiddenCat: string, viewedMatch: string, bagMatch: string;

beforeAll(async () => {
	shoes = await category("shoes");
	bags = await category("bags");
	hiddenCat = await category("hidden", false);
	byName = await product("by-name", { name: `Sugg ${WORD} sandal` });
	byTag = await product("by-tag", { tags: [`${WORD}tag`] });
	viewedMatch = await product("viewed-match", { name: `Sugg ${WORD} viewed` });
	hiddenProduct = await product("hidden", { name: `Sugg ${WORD} hidden`, isActive: false, categoryId: shoes, rating: 5 });
	soldOut = await product("sold-out", { name: `Sugg ${WORD} sold out`, stock: 0, categoryId: shoes, rating: 5 });
	inHiddenCat = await product("in-hidden-cat", { name: `Sugg ${WORD} in hidden`, categoryId: hiddenCat, rating: 5 });
	inShoesTop = await product("shoes-top", { categoryId: shoes, rating: 5 });
	inShoesLow = await product("shoes-low", { categoryId: shoes, rating: 2 });
	inBags = await product("bags", { categoryId: bags, rating: 4 });
	bagMatch = await product("bag-match", { name: `Sugg ${WORD}bagword clutch`, categoryId: bags, rating: 1 });
});

afterAll(async () => {
	// Store-wide counters these tests added (every search term here contains WORD).
	await prisma.activityDailyCount.deleteMany({
		where: { OR: [{ key: { in: [...ids.products, ...ids.categories] } }, { kind: "SEARCH", key: { contains: WORD } }] },
	});
	await prisma.orderItem.deleteMany({ where: { orderId: { in: ids.orders } } });
	await prisma.order.deleteMany({ where: { id: { in: ids.orders } } });
	const carts = await prisma.cart.findMany({ where: { userId: { in: ids.users } }, select: { id: true } });
	await prisma.cartItem.deleteMany({ where: { cartId: { in: carts.map((c) => c.id) } } });
	await prisma.cart.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.wishlistItem.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
	await prisma.product.deleteMany({ where: { id: { in: ids.products } } });
	await prisma.category.deleteMany({ where: { id: { in: ids.categories } } });
	await prisma.$disconnect();
});

describe("search terms kept for history", () => {
	it("are normalised, and anything that might be personal is never kept", () => {
		expect(cleanSearchTerm("  Red   DRESS  ")).toBe("red dress");
		expect(cleanSearchTerm("summer 2026")).toBe("summer 2026");
		expect(cleanSearchTerm("x".repeat(80))).toHaveLength(60);
		for (const personal of ["me@example.com", "ada@mail", "08031234567", "+234 803 123 4567", "0803-123-4567", "a", " ", 42, null]) {
			expect(cleanSearchTerm(personal)).toBeNull();
		}
	});
});

describe("recording searches and categories (signed in)", () => {
	it("stores cleaned terms only, and ignores unknown categories", async () => {
		const s = await shopper();
		expect((await s.post("/api/user/activity/searches", { term: `  Ankle ${WORD.toUpperCase()} ` })).status).toBe(204);
		expect((await s.post("/api/user/activity/searches", { term: "me@example.com" })).status).toBe(204);
		expect((await s.post("/api/user/activity/searches", { term: "08031234567" })).status).toBe(204);
		expect(await stored(s.id, "SEARCH")).toEqual([`ankle ${WORD}`]);

		expect((await s.post("/api/user/activity/categories", { categoryId: shoes })).status).toBe(204);
		expect((await s.post("/api/user/activity/categories", { categoryId: crypto.randomUUID() })).status).toBe(204);
		expect((await s.post("/api/user/activity/categories", { categoryId: "nope" })).status).toBe(400);
		expect(await stored(s.id, "CATEGORY")).toEqual([shoes]);
	});

	it(`keeps only the newest ${MAX_ACTIVITY} searches`, async () => {
		const s = await shopper();
		for (let i = 0; i < MAX_ACTIVITY + 2; i++) await s.post("/api/user/activity/searches", { term: `${WORD} ${"abcdefghijklmnopqrstuv"[i]}` });
		const terms = await stored(s.id, "SEARCH");
		expect(terms).toHaveLength(MAX_ACTIVITY);
		expect(terms[0]).toBe(`${WORD} v`);
		expect(terms).not.toContain(`${WORD} a`);
	});

	it("merges searches and categories from this device, dropping personal terms", async () => {
		const s = await shopper();
		const at = new Date().toISOString();
		const res = await s.post("/api/user/activity/merge", {
			searches: [{ term: "Linen Shirt", at }, { term: "ada@example.com", at }],
			categories: [{ id: bags, at }, { id: "nope", at }],
		});
		expect(res.status).toBe(204);
		expect(await stored(s.id, "SEARCH")).toEqual(["linen shirt"]);
		expect(await stored(s.id, "CATEGORY")).toEqual([bags]);
		const tooMany = Array.from({ length: MAX_ACTIVITY + 1 }, (_, i) => ({ term: `t${i}`, at }));
		expect((await s.post("/api/user/activity/merge", { searches: tooMany })).status).toBe(400);
	});

	it("failures are logged by code or name only, never with the message (which can hold a search term)", () => {
		const spy = vi.spyOn(logger.errors, "error").mockImplementation(() => logger.errors);
		try {
			logSafeFailure("Personalisation record search", Object.assign(new Error(`insert failed for "secret ${WORD}"`), { code: "P2010" }));
			logSafeFailure("Carousel suggestions", new TypeError(`bad term secret ${WORD}`));
			logSafeFailure("Carousel recommended", `thrown string ${WORD}`);
			const logged = spy.mock.calls.map((call) => String(call[0]));
			expect(logged).toEqual([
				"Personalisation record search failed: P2010",
				"Carousel suggestions failed: TypeError",
				"Carousel recommended failed: unknown error",
			]);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("Based on your search", () => {
	it("guest: matches terms by name or tag, then browsed categories; hidden, sold-out and viewed products are left out", async () => {
		const res = await request(app)
			.post("/api/products/suggestions")
			.send({ terms: [WORD, `${WORD}tag`, "me@example.com"], categories: [bags], exclude: [viewedMatch] });
		expect(res.status).toBe(200);
		const found = idsOf(res);
		expect(found).toEqual(expect.arrayContaining([byName, byTag, inBags]));
		expect(found.indexOf(inBags)).toBeGreaterThan(found.indexOf(byTag)); // categories come after terms
		for (const left of [viewedMatch, hiddenProduct, soldOut, inHiddenCat]) expect(found).not.toContain(left);
	});

	it("guest: empty without history, and refuses oversized lists", async () => {
		const empty = await request(app).post("/api/products/suggestions").send({});
		expect(empty.status).toBe(200);
		expect(empty.body.data).toEqual([]);
		expect((await request(app).post("/api/products/suggestions").send({ terms: ["a", "b", "c", "d", "e", "f"] })).status).toBe(400);
		expect((await request(app).post("/api/products/suggestions").send({ terms: "boots" })).status).toBe(400);
	});

	it("signed in: uses the account's history; without history returns nothing", async () => {
		const s = await shopper();
		await s.post("/api/user/activity/searches", { term: WORD });
		await s.post("/api/user/activity/views", { productId: viewedMatch });
		const found = idsOf(await s.get("/api/user/activity/based-on-search"));
		expect(found).toContain(byName);
		expect(found).not.toContain(viewedMatch);

		const fresh = await shopper();
		expect((await fresh.get("/api/user/activity/based-on-search")).body.data).toEqual([]);
	});
});

describe("Recommended for you", () => {
	it("guest with no history gets Popular picks", async () => {
		const res = await request(app).post("/api/products/recommended").send({});
		expect(res.status).toBe(200);
		expect(res.body.personalised).toBe(false);
		expect(res.body.data.length).toBeGreaterThan(0);
		for (const left of [hiddenProduct, soldOut, inHiddenCat]) expect(idsOf(res)).not.toContain(left);
	});

	it("guest: top rated in the viewed products' categories first, without excluded or hidden products", async () => {
		const res = await request(app).post("/api/products/recommended").send({ viewed: [inShoesLow], exclude: [inBags] });
		expect(res.body.personalised).toBe(true);
		const found = idsOf(res);
		expect(found.slice(0, 2)).toEqual([inShoesTop, inShoesLow]);
		for (const left of [inBags, hiddenProduct, soldOut]) expect(found).not.toContain(left);
	});

	it("guest who has only searched: top rated in the matching products' categories", async () => {
		const res = await request(app).post("/api/products/recommended").send({ terms: [`${WORD}bagword`] });
		expect(res.status).toBe(200);
		expect(res.body.personalised).toBe(true);
		expect(idsOf(res).slice(0, 2)).toEqual([inBags, bagMatch]);
		expect((await request(app).post("/api/products/recommended").send({ terms: ["a", "b", "c", "d", "e", "f"] })).status).toBe(400);
	});

	it("signed in, only searches so far: recommended from the searches, not Popular picks", async () => {
		const s = await shopper();
		await s.post("/api/user/activity/searches", { term: `${WORD}bagword` });
		const res = await s.get("/api/user/activity/recommended");
		expect(res.body.personalised).toBe(true);
		expect(idsOf(res).slice(0, 2)).toEqual([inBags, bagMatch]);
	});

	it("signed in: uses wishlist and orders, leaves out the cart and anything bought", async () => {
		const s = await shopper();
		await prisma.wishlistItem.create({ data: { userId: s.id, productId: inBags } });
		const order = await prisma.order.create({
			data: { userId: s.id, status: "DELIVERED", items: { create: [{ productId: inShoesLow, name: "Sugg shoes-low", priceKobo: 500_000, weightGrams: 500, quantity: 1 }] } },
		});
		ids.orders.push(order.id);
		await prisma.cart.create({ data: { userId: s.id, items: { create: [{ productId: inShoesTop, quantity: 1 }] } } });

		const res = await s.get("/api/user/activity/recommended");
		expect(res.status).toBe(200);
		expect(res.body.personalised).toBe(true);
		const found = idsOf(res);
		expect(found[0]).toBe(inBags); // top rated left in the shopper's categories (shoes top is in the cart)
		expect(found).not.toContain(inShoesTop); // in the cart
		expect(found).not.toContain(inShoesLow); // bought
	});

	it("signed in with no history at all: Popular picks", async () => {
		const s = await shopper();
		const res = await s.get("/api/user/activity/recommended");
		expect(res.status).toBe(200);
		expect(res.body.personalised).toBe(false);
		expect(res.body.data.length).toBeGreaterThan(0);
	});
});
