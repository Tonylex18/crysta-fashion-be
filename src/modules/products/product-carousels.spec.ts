import "dotenv/config";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// The flash sale exists only inside this test process (no FlashSale row is written), so no
// open storefront shows it and the dev database's own sales don't affect these cases.
let activeSale: Record<string, unknown> | null = null;
vi.mock("../flash-sales/flash-sale.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../flash-sales/flash-sale.service")>();
	return { ...actual, getCurrentFlashSale: vi.fn(async () => activeSale) };
});

import { app } from "../../app";
import { prisma } from "../../utils/prisma";

const stamp = Date.now();
const PRICE_KOBO = 987_600;
const productIds: string[] = [];

// Featured and top-rated, so they would rank first among flash-sale picks if they weren't filtered.
const createProduct = async (label: string, data: { isActive?: boolean; stock?: number } = {}) => {
	const product = await prisma.product.create({
		data: {
			name: `Carousel ${label}`,
			slug: `carousel-${label}-${stamp}`,
			priceKobo: PRICE_KOBO,
			price: PRICE_KOBO / 100,
			stock: data.stock ?? 10,
			isActive: data.isActive ?? true,
			featured: true,
			ratingAverage: 5,
			ratingCount: 9999,
		},
	});
	productIds.push(product.id);
	return product;
};

const sale = (discountPercentage: number) => {
	const now = Date.now();
	return {
		id: "test-sale",
		title: "Carousel test sale",
		discountPercentage,
		startsAt: new Date(now - 1000),
		endsAt: new Date(now + 60_000),
		isEnabled: true,
		createdAt: new Date(now),
		updatedAt: new Date(now),
	};
};

const byIds = (ids: string[]) => request(app).get("/api/products/by-ids").query({ ids: ids.join(",") });

let visible: { id: string };
let visibleTwo: { id: string };
let hidden: { id: string };
let soldOut: { id: string };

beforeAll(async () => {
	visible = await createProduct("visible");
	visibleTwo = await createProduct("visible-two");
	hidden = await createProduct("hidden", { isActive: false });
	soldOut = await createProduct("sold-out", { stock: 0 });
});

afterEach(() => {
	activeSale = null;
});

afterAll(async () => {
	await prisma.product.deleteMany({ where: { id: { in: productIds } } });
	await prisma.$disconnect();
});

describe("GET /api/products/by-ids", () => {
	it("returns only visible, in-stock products, in the order asked, without duplicates", async () => {
		const res = await byIds([hidden.id, visibleTwo.id, soldOut.id, visible.id, visibleTwo.id, "not-a-uuid", crypto.randomUUID()]);
		expect(res.status).toBe(200);
		expect(res.body.data.map((p: { id: string }) => p.id)).toEqual([visibleTwo.id, visible.id]);
	});

	it("returns an empty list when nothing is asked for", async () => {
		const res = await request(app).get("/api/products/by-ids");
		expect(res.status).toBe(200);
		expect(res.body.data).toEqual([]);
	});

	it("refuses more than 20 ids", async () => {
		const res = await byIds(Array.from({ length: 21 }, () => crypto.randomUUID()));
		expect(res.status).toBe(400);
	});

	it("prices with the running flash sale", async () => {
		activeSale = sale(25);
		const res = await byIds([visible.id]);
		expect(res.body.data[0].display_price_kobo).toBe(Math.round(PRICE_KOBO * 0.75));
		expect(res.body.data[0].flash_sale_active).toBe(true);
	});
});

describe("GET /api/products/flash-sale-picks", () => {
	it("is empty and inactive when no sale is running", async () => {
		const res = await request(app).get("/api/products/flash-sale-picks");
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ success: true, active: false, flash_sale: null, data: [] });
	});

	it("lists visible, in-stock products at the sale price, featured first, within the limit", async () => {
		activeSale = sale(30);
		const res = await request(app).get("/api/products/flash-sale-picks").query({ limit: 20 });
		expect(res.status).toBe(200);
		expect(res.body.active).toBe(true);
		expect(res.body.flash_sale).toMatchObject({ title: "Carousel test sale", discountPercentage: 30 });

		const items = res.body.data as Array<Record<string, any>>;
		const ids = items.map((p) => p.id);
		expect(items.length).toBeGreaterThan(0);
		expect(items.length).toBeLessThanOrEqual(20);
		expect(ids).toContain(visible.id);
		expect(ids).not.toContain(hidden.id);
		expect(ids).not.toContain(soldOut.id);
		for (const item of items) {
			expect(item.isActive).toBe(true);
			expect(item.stock).toBeGreaterThan(0);
			expect(item.flash_sale_active).toBe(true);
			expect(item.display_price_kobo).toBe(Math.round(item.original_price_kobo * 0.7));
		}
		const firstNotFeatured = items.findIndex((p) => !p.featured);
		if (firstNotFeatured >= 0) expect(items.slice(firstNotFeatured).every((p) => !p.featured)).toBe(true);
	});

	it("keeps the limit between 1 and 20", async () => {
		activeSale = sale(10);
		const res = await request(app).get("/api/products/flash-sale-picks").query({ limit: 500 });
		expect(res.body.data.length).toBeLessThanOrEqual(20);
	});
});
