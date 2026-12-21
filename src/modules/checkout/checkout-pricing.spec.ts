import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Paystack is never called; the amount it would be asked to charge is captured.
const charged: Array<{ amount_kobo: number; reference: string }> = [];
vi.mock("../payments/paystack.service", () => ({
	paystackService: {
		initializeTransaction: vi.fn(async (input: { amount_kobo: number; reference: string }) => {
			charged.push(input);
			return { reference: input.reference, authorization_url: "https://checkout.paystack.test/x", access_code: "test" };
		}),
		verifyTransaction: vi.fn(),
	},
}));

// The flash sale exists only inside this test process: checkout prices through the real
// getProductPricing, but no FlashSale row is written, so no open storefront ever shows it.
// It also keeps the other cases independent of any real sale running in the database.
let activeSale: Record<string, unknown> | null = null;
vi.mock("../flash-sales/flash-sale.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../flash-sales/flash-sale.service")>();
	return { ...actual, getCurrentFlashSale: vi.fn(async () => activeSale) };
});

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";

// Uses its own states, cities, rates, products and shoppers, and restores the shipping settings,
// so the dev database is left as it was.

const stamp = Date.now();
const PASSWORD = "Pricing-password-123!";
const SETTINGS = { bufferPercentage: 10, defaultFeeKobo: 200_000, minimumFeeKobo: 150_000 };
const RATED_FEE_BASE = 500_000;
const PRICE_KOBO = 1_234_500;

const ratedState = `Pricingrated ${stamp}`;
const inactiveState = `Pricinginactive ${stamp}`;
const unratedState = `Pricingunrated ${stamp}`;
const CITY = "Testcity";

// Pickup: a state of its own whose rate and station the tests close and re-price.
const changingState = `PRICINGPICKUP ${stamp}`;
const CHANGING_FEE_BASE = 300_000;
const stations: Record<"open" | "closed" | "unpriced" | "changing", string> = { open: "", closed: "", unpriced: "", changing: "" };
const pickupChoice = (stationId: string, extra: object = {}) => ({ station_id: stationId, contact_name: " Ada Obi ", contact_phone: "0803 123 4567", ...extra });

// The fee rule (base + buffer %, never below the minimum), written out independently of the service.
const feeFor = (base: number) => Math.max(SETTINGS.minimumFeeKobo, Math.round(base * (1 + SETTINGS.bufferPercentage / 100)));

let savedSettings: Record<string, unknown> | null = null;
const userIds: string[] = [];
const productIds: string[] = [];
const stateIds: string[] = [];

const createProduct = async (label: string, stock = 20) => {
	const product = await prisma.product.create({
		data: { name: `Pricing ${label}`, slug: `pricing-${label}-${stamp}`, priceKobo: PRICE_KOBO, price: PRICE_KOBO / 100, stock, weightGrams: 400 },
	});
	productIds.push(product.id);
	return product;
};

const createShopper = async () => {
	const hash = hashPassword(PASSWORD);
	const user = await prisma.user.create({
		data: { email: `pricing-${stamp}-${userIds.length}@example.com`, name: "Pricing Test", password: hash, passwordHash: hash, isEmailVerified: true },
	});
	userIds.push(user.id);
	const login = await request(app).post("/api/user/login").send({ email: user.email, password: PASSWORD });
	expect(login.status).toBe(200);
	const auth = `Bearer ${login.body.accessToken}`;
	return {
		user,
		auth,
		post: (path: string, body: object = {}) => request(app).post(path).set("Authorization", auth).send(body),
		put: (path: string, body: object = {}) => request(app).put(path).set("Authorization", auth).send(body),
		get: (path: string) => request(app).get(path).set("Authorization", auth),
	};
};
type Shopper = Awaited<ReturnType<typeof createShopper>>;

const address = (state: string, city = CITY) => ({ state, city, street: "1 Test Street", phone: "08031234567" });

const startWith = async (shopper: Shopper, productId: string, quantity: number) => {
	expect((await shopper.post("/api/cart/items", { product_id: productId, quantity })).status).toBe(200);
	const started = await shopper.post("/api/checkout/start");
	expect(started.status).toBe(201);
	return started.body.checkout_id as string;
};

const previousHomeDelivery = process.env.HOME_DELIVERY_ENABLED;

beforeAll(async () => {
	// Most cases here price by address, which is behind the home-delivery switch.
	process.env.HOME_DELIVERY_ENABLED = "true";
	savedSettings = await prisma.shippingSettings.findFirst();
	await prisma.shippingSettings.upsert({ where: { singleton: true }, create: { singleton: true, ...SETTINGS }, update: SETTINGS });

	for (const name of [ratedState, inactiveState, unratedState]) {
		const state = await prisma.state.create({ data: { name, cities: { create: { name: CITY } } } });
		stateIds.push(state.id);
	}
	await prisma.shippingRate.create({ data: { state: ratedState.toUpperCase(), baseFeeKobo: RATED_FEE_BASE } });
	await prisma.shippingRate.create({ data: { state: inactiveState.toUpperCase(), baseFeeKobo: 9_000_000, isActive: false } });
	await prisma.shippingRate.create({ data: { state: changingState, baseFeeKobo: CHANGING_FEE_BASE } });

	const station = async (state: string, label: string, isActive = true) =>
		(
			await prisma.pickupStation.create({
				data: { name: `Pricing park ${label}`, address: "1 Park Road", state, city: CITY, latitude: 6.5, longitude: 3.4, logisticsName: "Test Logistics", logisticsPhone: "+2348031111111", isActive },
			})
		).id;
	stations.open = await station(ratedState.toUpperCase(), "open");
	stations.closed = await station(ratedState.toUpperCase(), "closed", false);
	stations.unpriced = await station(inactiveState.toUpperCase(), "unpriced");
	stations.changing = await station(changingState, "changing");
});

afterAll(async () => {
	const checkouts = await prisma.checkout.findMany({ where: { userId: { in: userIds } }, select: { id: true } });
	const checkoutIds = checkouts.map((c) => c.id);
	await prisma.checkoutItem.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutPricing.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutAddress.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkoutPickup.deleteMany({ where: { checkoutId: { in: checkoutIds } } });
	await prisma.checkout.deleteMany({ where: { id: { in: checkoutIds } } });
	await prisma.pickupStation.deleteMany({ where: { id: { in: Object.values(stations).filter(Boolean) } } });
	const carts = await prisma.cart.findMany({ where: { userId: { in: userIds } }, select: { id: true } });
	await prisma.cartItem.deleteMany({ where: { cartId: { in: carts.map((c) => c.id) } } });
	await prisma.cart.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.address.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.product.deleteMany({ where: { id: { in: productIds } } });
	await prisma.shippingRate.deleteMany({ where: { state: { in: [ratedState, inactiveState, changingState].map((s) => s.toUpperCase()) } } });
	await prisma.city.deleteMany({ where: { stateId: { in: stateIds } } });
	await prisma.state.deleteMany({ where: { id: { in: stateIds } } });
	if (savedSettings) {
		const { bufferPercentage, defaultFeeKobo, minimumFeeKobo } = savedSettings as typeof SETTINGS;
		await prisma.shippingSettings.update({ where: { singleton: true }, data: { bufferPercentage, defaultFeeKobo, minimumFeeKobo } });
	} else {
		await prisma.shippingSettings.deleteMany({ where: { singleton: true } });
	}
	if (previousHomeDelivery === undefined) delete process.env.HOME_DELIVERY_ENABLED;
	else process.env.HOME_DELIVERY_ENABLED = previousHomeDelivery;
	await prisma.$disconnect();
});

describe("shipping fee by state", () => {
	it("uses the state's rate plus the buffer, and the default fee before an address is set", async () => {
		const shopper = await createShopper();
		const product = await createProduct("rated");
		const checkoutId = await startWith(shopper, product.id, 2);

		const started = await prisma.checkoutPricing.findUniqueOrThrow({ where: { checkoutId } });
		expect(started.shippingFeeKobo).toBe(feeFor(SETTINGS.defaultFeeKobo));

		const res = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
		expect(res.status).toBe(200);
		const pricing = res.body.checkout.pricing_snapshot;
		expect(pricing.shipping_fee_kobo).toBe(feeFor(RATED_FEE_BASE));
		expect(pricing.items_subtotal_kobo).toBe(PRICE_KOBO * 2);
		expect(pricing.grand_total_kobo).toBe(PRICE_KOBO * 2 + feeFor(RATED_FEE_BASE));
		expect(res.body.available_shipping_options[0].price_kobo).toBe(feeFor(RATED_FEE_BASE));
	});

	it("matches the state case-insensitively", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("case")).id, 1);
		const res = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState.toLowerCase(), CITY.toUpperCase()));
		expect(res.status).toBe(200);
		expect(res.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(RATED_FEE_BASE));
	});

	it("falls back to the default fee for a state with no rate or an inactive one", async () => {
		for (const state of [unratedState, inactiveState]) {
			const shopper = await createShopper();
			const checkoutId = await startWith(shopper, (await createProduct(`fallback-${state.length}-${userIds.length}`)).id, 1);
			const res = await shopper.post(`/api/checkout/${checkoutId}/address`, address(state));
			expect(res.status).toBe(200);
			expect(res.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(SETTINGS.defaultFeeKobo));
			expect(res.body.checkout.pricing_snapshot.grand_total_kobo).toBe(PRICE_KOBO + feeFor(SETTINGS.defaultFeeKobo));
		}
	});
});

describe("unknown locations", () => {
	it("rejects an unknown state or city and leaves the checkout unpriced for payment", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("unknown")).id, 1);

		const badState = await shopper.post(`/api/checkout/${checkoutId}/address`, address(`Atlantis ${stamp}`));
		expect(badState.status).toBe(400);
		expect(badState.body.message).toMatch(/Unknown state/);

		const badCity = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState, "Nowhere"));
		expect(badCity.status).toBe(400);
		expect(badCity.body.message).toMatch(/Unknown city/);

		const checkout = await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId }, include: { shippingAddress: true } });
		expect(checkout.status).toBe("AWAITING_ADDRESS");
		expect(checkout.shippingAddress).toBeNull();
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(400);
		expect(charged.some((c) => c.reference.includes(checkoutId))).toBe(false);
	});
});

describe("re-pricing when the cart changes", () => {
	it("refuses to take payment on the old total, then recomputes the fee and total", async () => {
		const shopper = await createShopper();
		const product = await createProduct("reprice");
		const checkoutId = await startWith(shopper, product.id, 1);
		const priced = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
		expect(priced.body.checkout.pricing_snapshot.grand_total_kobo).toBe(PRICE_KOBO + feeFor(RATED_FEE_BASE));
		const versionBefore = priced.body.checkout.snapshot_version;

		// The shopper adds two more after pricing.
		expect((await shopper.post("/api/cart/items", { product_id: product.id, quantity: 2 })).status).toBe(200);

		expect((await shopper.post(`/api/checkout/${checkoutId}/select-shipping`)).status).toBe(409);
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(409);
		expect(charged.some((c) => c.reference.includes(checkoutId))).toBe(false);

		// Pricing again picks up the new quantity.
		const repriced = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
		expect(repriced.status).toBe(200);
		const pricing = repriced.body.checkout.pricing_snapshot;
		expect(pricing.items_subtotal_kobo).toBe(PRICE_KOBO * 3);
		expect(pricing.grand_total_kobo).toBe(PRICE_KOBO * 3 + feeFor(RATED_FEE_BASE));
		expect(repriced.body.checkout.snapshot_version).toBeGreaterThan(versionBefore);

		// And Paystack is asked for exactly that total.
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		expect(charged.filter((c) => c.reference.includes(checkoutId)).map((c) => c.amount_kobo)).toEqual([pricing.grand_total_kobo]);
	});

	it("treats editing a quantity or removing an item as a cart change too", async () => {
		const shopper = await createShopper();
		const kept = await createProduct("kept");
		const dropped = await createProduct("dropped");
		expect((await shopper.post("/api/cart/items", { product_id: dropped.id, quantity: 1 })).status).toBe(200);
		const checkoutId = await startWith(shopper, kept.id, 1);
		await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));

		const cart = (await shopper.get("/api/cart")).body;
		const itemId = (productId: string) => cart.items.find((i: any) => i.product_id === productId).id;

		expect((await shopper.put(`/api/cart/items/${itemId(kept.id)}`, { quantity: 4 })).status).toBe(200);
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(409);
		await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));

		expect((await request(app).delete(`/api/cart/items/${itemId(dropped.id)}`).set("Authorization", shopper.auth)).status).toBe(200);
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(409);

		const repriced = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
		expect(repriced.body.checkout.pricing_snapshot.items_subtotal_kobo).toBe(PRICE_KOBO * 4);
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		expect(charged.filter((c) => c.reference.includes(checkoutId)).map((c) => c.amount_kobo)).toEqual([
			repriced.body.checkout.pricing_snapshot.grand_total_kobo,
		]);
	});

	it("recomputes the fee when the delivery state changes", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("restate")).id, 1);
		await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
		const moved = await shopper.post(`/api/checkout/${checkoutId}/address`, address(unratedState));
		expect(moved.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(SETTINGS.defaultFeeKobo));
		expect(moved.body.checkout.pricing_snapshot.grand_total_kobo).toBe(PRICE_KOBO + feeFor(SETTINGS.defaultFeeKobo));
	});
});

describe("flash-sale totals", () => {
	it("charges the sale price once: subtotal is discounted, savings are shown but not subtracted again", async () => {
		const shopper = await createShopper();
		const product = await createProduct("flash");
		const now = Date.now();
		activeSale = {
			id: "test-sale",
			title: "Pricing test sale",
			discountPercentage: 20,
			startsAt: new Date(now - 1000),
			endsAt: new Date(now + 60_000),
			isEnabled: true,
			createdAt: new Date(now),
			updatedAt: new Date(now),
		};
		try {
			const checkoutId = await startWith(shopper, product.id, 3);
			const res = await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState));
			expect(res.status).toBe(200);

			const salePrice = Math.round(PRICE_KOBO * 0.8);
			const pricing = res.body.checkout.pricing_snapshot;
			expect(pricing.items_subtotal_kobo).toBe(salePrice * 3);
			expect(pricing.discounts_total_kobo).toBe((PRICE_KOBO - salePrice) * 3);
			expect(pricing.grand_total_kobo).toBe(salePrice * 3 + feeFor(RATED_FEE_BASE));

			const items = await prisma.checkoutItem.findMany({ where: { checkoutId } });
			expect(items.map((i) => i.priceKobo)).toEqual([salePrice]);

			expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
			expect(charged.filter((c) => c.reference.includes(checkoutId)).map((c) => c.amount_kobo)).toEqual([pricing.grand_total_kobo]);
		} finally {
			activeSale = null;
		}
	});

	it("shows the same sale price in the carousels as checkout charges", async () => {
		const shopper = await createShopper();
		const product = await createProduct("carousel");
		const now = Date.now();
		activeSale = {
			id: "test-sale",
			title: "Pricing test sale",
			discountPercentage: 15,
			startsAt: new Date(now - 1000),
			endsAt: new Date(now + 60_000),
			isEnabled: true,
			createdAt: new Date(now),
			updatedAt: new Date(now),
		};
		try {
			const carousel = await request(app).get("/api/products/by-ids").query({ ids: product.id });
			const shown = carousel.body.data[0].display_price_kobo;

			const checkoutId = await startWith(shopper, product.id, 1);
			expect((await shopper.post(`/api/checkout/${checkoutId}/address`, address(ratedState))).status).toBe(200);
			const items = await prisma.checkoutItem.findMany({ where: { checkoutId } });
			expect(items.map((i) => i.priceKobo)).toEqual([shown]);
			expect(shown).toBe(Math.round(PRICE_KOBO * 0.85));
		} finally {
			activeSale = null;
		}
	});
});

describe("pickup stations", () => {
	const chargesFor = (checkoutId: string) => charged.filter((c) => c.reference.includes(checkoutId)).map((c) => c.amount_kobo);

	it("charges the station's state rate and stores the station with the contact's normalised phone", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("pickup")).id, 2);

		const res = await shopper.post(`/api/checkout/${checkoutId}/pickup`, pickupChoice(stations.open, { state: ratedState }));
		expect(res.status).toBe(200);
		const pricing = res.body.checkout.pricing_snapshot;
		expect(pricing.shipping_fee_kobo).toBe(feeFor(RATED_FEE_BASE));
		expect(pricing.grand_total_kobo).toBe(PRICE_KOBO * 2 + feeFor(RATED_FEE_BASE));
		expect(res.body.checkout.pickup).toMatchObject({ station_id: stations.open, contact_name: "Ada Obi", contact_phone: "+2348031234567" });
		expect(res.body.checkout.pickup).not.toHaveProperty("logistics_phone");

		const saved = await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId }, include: { pickup: true } });
		expect(saved.status).toBe("AWAITING_PAYMENT");
		expect(saved.pickup).toMatchObject({ stationId: stations.open, contactName: "Ada Obi", contactPhone: "+2348031234567" });

		expect((await shopper.post(`/api/checkout/${checkoutId}/select-shipping`)).body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(RATED_FEE_BASE));
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		expect(chargesFor(checkoutId)).toEqual([pricing.grand_total_kobo]);
	});

	it("ignores a fee or total sent by the shopper", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("tamper")).id, 1);
		const res = await shopper.post(
			`/api/checkout/${checkoutId}/pickup`,
			pickupChoice(stations.open, { shipping_fee_kobo: 0, fee_kobo: 0, grand_total_kobo: 100, pricing_snapshot: { shipping_fee_kobo: 0, grand_total_kobo: 100 } }),
		);
		expect(res.status).toBe(200);
		expect(res.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(RATED_FEE_BASE));
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		expect(chargesFor(checkoutId)).toEqual([PRICE_KOBO + feeFor(RATED_FEE_BASE)]);
	});

	it("refuses unknown, inactive and unpriced stations, one outside the chosen state, and bad contact details", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("refuse")).id, 1);
		const refused: Array<[string, object]> = [
			["unknown station", pickupChoice("00000000-0000-4000-8000-000000000000")],
			["inactive station", pickupChoice(stations.closed)],
			["station whose state rate is off", pickupChoice(stations.unpriced)],
			["station outside the chosen state", pickupChoice(stations.open, { state: unratedState })],
			["not a station id", pickupChoice("../../etc")],
			["no contact name", pickupChoice(stations.open, { contact_name: "   " })],
			["landline-style phone", pickupChoice(stations.open, { contact_phone: "012345678" })],
			["no phone", pickupChoice(stations.open, { contact_phone: undefined })],
		];
		for (const [label, body] of refused) {
			const res = await shopper.post(`/api/checkout/${checkoutId}/pickup`, body);
			expect(res.status, label).toBe(400);
			expect(JSON.stringify(res.body), label).not.toMatch(/prisma|stack|invalid input syntax/i);
		}

		const checkout = await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId }, include: { pickup: true } });
		expect(checkout.status).toBe("AWAITING_ADDRESS");
		expect(checkout.pickup).toBeNull();
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(400);
		expect(chargesFor(checkoutId)).toEqual([]);
	});

	it("won't take payment once the station closes or its state's fee changes", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("stale")).id, 1);
		expect((await shopper.post(`/api/checkout/${checkoutId}/pickup`, pickupChoice(stations.changing))).status).toBe(200);

		await prisma.pickupStation.update({ where: { id: stations.changing }, data: { isActive: false } });
		try {
			expect((await shopper.post(`/api/checkout/${checkoutId}/select-shipping`)).status).toBe(400);
			expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(400);
		} finally {
			await prisma.pickupStation.update({ where: { id: stations.changing }, data: { isActive: true } });
		}
		expect(chargesFor(checkoutId)).toEqual([]);

		// A first Paystack link is made, then the fee goes up: the old link isn't handed out again.
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		await prisma.shippingRate.update({ where: { state: changingState }, data: { baseFeeKobo: CHANGING_FEE_BASE * 2 } });
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(409);

		const again = await shopper.post(`/api/checkout/${checkoutId}/pickup`, pickupChoice(stations.changing));
		expect(again.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(feeFor(CHANGING_FEE_BASE * 2));
		expect((await shopper.post(`/api/checkout/${checkoutId}/init-payment`)).status).toBe(200);
		expect(chargesFor(checkoutId)).toEqual([PRICE_KOBO + feeFor(CHANGING_FEE_BASE), PRICE_KOBO + feeFor(CHANGING_FEE_BASE * 2)]);
	});

	it("keeps one delivery method: a station replaces an earlier address", async () => {
		const shopper = await createShopper();
		const checkoutId = await startWith(shopper, (await createProduct("replace")).id, 1);
		expect((await shopper.post(`/api/checkout/${checkoutId}/address`, address(unratedState))).status).toBe(200);
		expect((await shopper.post(`/api/checkout/${checkoutId}/pickup`, pickupChoice(stations.open))).status).toBe(200);
		const checkout = await prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId }, include: { pickup: true, shippingAddress: true } });
		expect(checkout.shippingAddress).toBeNull();
		expect(checkout.pickup?.stationId).toBe(stations.open);
	});

	it("switches home delivery off unless HOME_DELIVERY_ENABLED is true", async () => {
		const shopper = await createShopper();
		const withAddress = await startWith(shopper, (await createProduct("home-off")).id, 1);
		expect((await shopper.post(`/api/checkout/${withAddress}/address`, address(ratedState))).status).toBe(200);

		delete process.env.HOME_DELIVERY_ENABLED;
		try {
			const res = await shopper.post(`/api/checkout/${withAddress}/address`, address(ratedState));
			expect(res.status).toBe(400);
			expect(res.body.message).toMatch(/pickup station/);
			// A checkout priced by address while it was on can't be paid for now.
			expect((await shopper.post(`/api/checkout/${withAddress}/select-shipping`)).status).toBe(400);
			expect((await shopper.post(`/api/checkout/${withAddress}/init-payment`)).status).toBe(400);
			expect(chargesFor(withAddress)).toEqual([]);
		} finally {
			process.env.HOME_DELIVERY_ENABLED = "true";
		}
	});

	it("lists active stations by state with the state's fee, without the logistics phone", async () => {
		const res = await request(app).get("/api/pickup-stations");
		expect(res.status).toBe(200);
		const states = res.body.data.states as Array<{ state: string; fee_kobo: number; stations: Array<Record<string, unknown>> }>;
		const rated = states.find((s) => s.state === ratedState.toUpperCase());
		expect(rated?.fee_kobo).toBe(feeFor(RATED_FEE_BASE));
		expect(rated?.stations.map((s) => s.id)).toEqual([stations.open]);
		expect(states.some((s) => s.state === inactiveState.toUpperCase())).toBe(false);
		for (const state of states) for (const station of state.stations) expect(station).not.toHaveProperty("logistics_phone");
	});
});
