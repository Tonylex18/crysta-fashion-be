import "dotenv/config";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Paystack is never called; init-payment must stop before it for a hidden category.
vi.mock("../payments/paystack.service", () => ({
	paystackService: {
		initializeTransaction: vi.fn(async (input: { reference: string }) => ({ reference: input.reference, authorization_url: "https://checkout.paystack.test/x", access_code: "test" })),
		verifyTransaction: vi.fn(),
	},
}));

// The flash sale exists only in this test process, for the flash-sale picks case.
let activeSale: Record<string, unknown> | null = null;
vi.mock("../flash-sales/flash-sale.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../flash-sales/flash-sale.service")>();
	return { ...actual, getCurrentFlashSale: vi.fn(async () => activeSale) };
});

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";

// Own categories, products, state and shopper; all removed afterwards.
const stamp = Date.now();
const TAG = `catvis${stamp}`;
const PASSWORD = "Catvis-password-123!";
const stateName = `Catvis ${stamp}`;
const ids = { categories: [] as string[], products: [] as string[], users: [] as string[], states: [] as string[] };

const category = async (label: string, data: { isActive?: boolean; parentId?: string } = {}) => {
	const created = await prisma.category.create({ data: { name: `Catvis ${label} ${stamp}`, slug: `catvis-${label}-${stamp}`, ...data } });
	ids.categories.push(created.id);
	return created;
};

// Featured, top rated and tagged, so each would show first in every list if it weren't filtered.
const product = async (label: string, categoryId: string | null) => {
	const created = await prisma.product.create({
		data: {
			name: `${TAG} ${label}`,
			slug: `${TAG}-${label}`,
			priceKobo: 500_000,
			price: 5000,
			stock: 10,
			featured: true,
			ratingAverage: 5,
			ratingCount: 99_999,
			tags: [TAG],
			categoryId,
		},
	});
	ids.products.push(created.id);
	return created;
};

let visibleSub: { id: string };
let hiddenTop: { id: string };
let subOfHidden: { id: string };
let shown: { id: string };
let inHidden: { id: string };
let inSubOfHidden: { id: string };
let uncategorised: { id: string };

const listIds = (res: request.Response) => (res.body.data as Array<{ id: string }>).map((p) => p.id);
const expectOnlyVisible = (found: string[]) => {
	expect(found).toContain(shown.id);
	expect(found).toContain(uncategorised.id);
	expect(found).not.toContain(inHidden.id);
	expect(found).not.toContain(inSubOfHidden.id);
};

const shopper = async () => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `${TAG}-${ids.users.length}@example.com`, name: "Catvis", password: hash, passwordHash: hash, isEmailVerified: true },
	});
	ids.users.push(user.id);
	const login = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
	const auth = `Bearer ${login.body.accessToken}`;
	return { post: (path: string, body: object = {}) => request(app).post(path).set("Authorization", auth).send(body) };
};

const previousHomeDelivery = process.env.HOME_DELIVERY_ENABLED;

beforeAll(async () => {
	// The checkout case prices by address, which is behind the home-delivery switch.
	process.env.HOME_DELIVERY_ENABLED = "true";
	const visibleParent = await category("parent");
	visibleSub = await category("sub", { parentId: visibleParent.id });
	hiddenTop = await category("hidden", { isActive: false });
	const hiddenParent = await category("hidden-parent", { isActive: false });
	subOfHidden = await category("sub-of-hidden", { parentId: hiddenParent.id });

	shown = await product("shown", visibleSub.id);
	inHidden = await product("in-hidden", hiddenTop.id);
	inSubOfHidden = await product("in-sub-of-hidden", subOfHidden.id);
	uncategorised = await product("uncategorised", null);

	const state = await prisma.state.create({ data: { name: stateName, cities: { create: { name: "Testcity" } } } });
	ids.states.push(state.id);
});

afterEach(() => {
	activeSale = null;
});

afterAll(async () => {
	const checkouts = await prisma.checkout.findMany({ where: { userId: { in: ids.users } }, select: { id: true } });
	const checkoutIds = checkouts.map((c) => c.id);
	await prisma.checkoutItem.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutPricing.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutAddress.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkout.deleteMany({ where: { id: { in: checkoutIds } } });
	const carts = await prisma.cart.findMany({ where: { userId: { in: ids.users } }, select: { id: true } });
	await prisma.cartItem.deleteMany({ where: { cartId: { in: carts.map((c) => c.id) } } });
	await prisma.cart.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.address.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: ids.users } } });
	await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
	await prisma.product.deleteMany({ where: { id: { in: ids.products } } });
	await prisma.category.deleteMany({ where: { id: { in: ids.categories }, parentId: { not: null } } });
	await prisma.category.deleteMany({ where: { id: { in: ids.categories } } });
	await prisma.city.deleteMany({ where: { stateId: { in: ids.states } } });
	await prisma.state.deleteMany({ where: { id: { in: ids.states } } });
	if (previousHomeDelivery === undefined) delete process.env.HOME_DELIVERY_ENABLED;
	else process.env.HOME_DELIVERY_ENABLED = previousHomeDelivery;
	await prisma.$disconnect();
});

describe("products in a hidden category are hidden from shoppers", () => {
	it("listing", async () => {
		expectOnlyVisible(listIds(await request(app).get("/api/products/get-products").query({ search: TAG, limit: 100 })));
	});

	it("search", async () => {
		expectOnlyVisible(listIds(await request(app).get("/api/products/search-products").query({ q: TAG, limit: 100 })));
	});

	it("featured and top rated", async () => {
		for (const path of ["/api/products/get-featured", "/api/products/get-top-rated"]) {
			const found = listIds(await request(app).get(path).query({ limit: 50 }));
			expect(found).not.toContain(inHidden.id);
			expect(found).not.toContain(inSubOfHidden.id);
		}
	});

	it("category pages", async () => {
		expect(listIds(await request(app).get(`/api/products/category/${hiddenTop.id}`))).toEqual([]);
		expect(listIds(await request(app).get(`/api/products/category/${subOfHidden.id}`))).toEqual([]);
		expect(listIds(await request(app).get(`/api/products/category/${visibleSub.id}`))).toEqual([shown.id]);
	});

	it("product page", async () => {
		expect((await request(app).get(`/api/products/get-single-product/${shown.id}`)).status).toBe(200);
		expect((await request(app).get(`/api/products/get-single-product/${inHidden.id}`)).status).toBe(404);
		expect((await request(app).get(`/api/products/get-single-product/${inSubOfHidden.id}`)).status).toBe(404);
	});

	it("carousels (recently viewed and flash-sale picks)", async () => {
		const byIds = await request(app).get("/api/products/by-ids").query({ ids: [shown.id, inHidden.id, inSubOfHidden.id, uncategorised.id].join(",") });
		expect(listIds(byIds)).toEqual([shown.id, uncategorised.id]);

		activeSale = { id: "t", title: "t", discountPercentage: 10, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60_000), isEnabled: true, createdAt: new Date(), updatedAt: new Date() };
		const picks = listIds(await request(app).get("/api/products/flash-sale-picks").query({ limit: 20 }));
		expect(picks).not.toContain(inHidden.id);
		expect(picks).not.toContain(inSubOfHidden.id);
	});

	it("cart: can't add a product from a hidden category", async () => {
		const s = await shopper();
		expect((await s.post("/api/cart/items", { product_id: inHidden.id, quantity: 1 })).status).toBe(404);
		expect((await s.post("/api/cart/items", { product_id: inSubOfHidden.id, quantity: 1 })).status).toBe(404);
		expect((await s.post("/api/cart/items", { product_id: shown.id, quantity: 1 })).status).toBe(200);
	});

	it("checkout: refused when the category is hidden after the item is in the cart, before and after pricing", async () => {
		const lateCategory = await category("late");
		const late = await product("late", lateCategory.id);

		// Hidden before checkout starts.
		const first = await shopper();
		expect((await first.post("/api/cart/items", { product_id: late.id, quantity: 1 })).status).toBe(200);
		await prisma.category.update({ where: { id: lateCategory.id }, data: { isActive: false } });
		const refused = await first.post("/api/checkout/start");
		expect(refused.status).toBe(400);
		expect(refused.body.message).toMatch(/no longer available/);

		// Hidden after the checkout was priced: payment can't start.
		await prisma.category.update({ where: { id: lateCategory.id }, data: { isActive: true } });
		const second = await shopper();
		expect((await second.post("/api/cart/items", { product_id: late.id, quantity: 1 })).status).toBe(200);
		const started = await second.post("/api/checkout/start");
		expect(started.status).toBe(201);
		const checkoutId = started.body.checkout_id;
		const priced = await second.post(`/api/checkout/${checkoutId}/address`, { state: stateName, city: "Testcity", street: "1 Test Street", phone: "08031234567" });
		expect(priced.status).toBe(200);
		await prisma.category.update({ where: { id: lateCategory.id }, data: { isActive: false } });
		const pay = await second.post(`/api/checkout/${checkoutId}/init-payment`);
		expect(pay.status).toBe(400);
		expect(pay.body.message).toMatch(/no longer available/);
	});
});

