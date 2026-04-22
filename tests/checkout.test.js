require("ts-node/register/transpile-only");

const request = require("supertest");
const mongoose = require("mongoose");
const crypto = require("crypto");

jest.mock("../src/modules/payments/paystack.service", () => ({
	paystackService: {
		verifyTransaction: jest.fn(),
		initializeTransaction: jest.fn(),
	},
}));

const { app } = require("../src/app");
const User = require("../src/database/models/User").default;
const Cart = require("../src/database/models/Cart").default;
const Product = require("../src/database/models/Product").default;
const Checkout = require("../src/database/models/Checkout").default;
const Order = require("../src/database/models/Order").default;

const { paystackService } = require("../src/modules/payments/paystack.service");

const createUserAndToken = async () => {
	const res = await request(app)
		.post("/api/user/sign-up")
		.send({ name: "Test User", email: "test@example.com", password: "password123" });
	return res.body.accessToken;
};

const createProduct = async () => {
	return await Product.create({
		name: "Test Product",
		slug: `test-product-${Date.now()}`,
		description: "Test",
		price: 1000,
		price_kobo: 100000,
		category_id: new mongoose.Types.ObjectId(),
		stock: 10,
		weight: 1,
		weight_grams: 500,
		is_fragile: false,
		is_oversize: false,
		featured: false,
		isActive: true,
	});
};

beforeAll(async () => {
	await mongoose.connect(process.env.MONGODB_URI);
});

afterAll(async () => {
	await mongoose.disconnect();
});

beforeEach(async () => {
	await mongoose.connection.db.dropDatabase();
});

test("address sets shipping fee to zero", async () => {
	const token = await createUserAndToken();
	const product = await createProduct();

	await request(app)
		.post("/api/cart/items")
		.set("Authorization", `Bearer ${token}`)
		.send({ product_id: product._id, quantity: 1 });

	const startRes = await request(app)
		.post("/api/checkout/start")
		.set("Authorization", `Bearer ${token}`)
		.send();

	const checkoutId = startRes.body.checkout_id;

	const addressRes = await request(app)
		.post(`/api/checkout/${checkoutId}/address`)
		.set("Authorization", `Bearer ${token}`)
		.send({ state: "Lagos", city: "Ikeja", street: "12 Allen", phone: "+2348010000000" });

	expect(addressRes.status).toBe(200);
	expect(addressRes.body.available_shipping_options).toEqual([]);
	expect(addressRes.body.checkout.status).toBe("awaiting_payment");
	expect(addressRes.body.checkout.pricing_snapshot.shipping_fee_kobo).toBe(0);
});

test("repricing version bump when cart changes", async () => {
	const token = await createUserAndToken();
	const product = await createProduct();

	await request(app)
		.post("/api/cart/items")
		.set("Authorization", `Bearer ${token}`)
		.send({ product_id: product._id, quantity: 1 });

	const startRes = await request(app)
		.post("/api/checkout/start")
		.set("Authorization", `Bearer ${token}`)
		.send();

	const checkoutId = startRes.body.checkout_id;
	const initialVersion = startRes.body.snapshot_version;

	await request(app)
		.post("/api/cart/items")
		.set("Authorization", `Bearer ${token}`)
		.send({ product_id: product._id, quantity: 1 });

	const addressRes = await request(app)
		.post(`/api/checkout/${checkoutId}/address`)
		.set("Authorization", `Bearer ${token}`)
		.send({ state: "Lagos", city: "Ikeja", street: "12 Allen", phone: "+2348010000000" });

	expect(addressRes.body.checkout.snapshot_version).toBeGreaterThan(initialVersion);
});

test("webhook idempotency creates a single order", async () => {
	const user = await User.create({
		email: "pay@example.com",
		password: "hash",
		password_hash: "hash",
		isEmailVerified: true,
	});

	const product = await createProduct();

	await Cart.create({
		user_id: user._id,
		items: [{ product_id: product._id, quantity: 1 }],
	});

	const checkout = await Checkout.create({
		user_id: user._id,
		cart_snapshot: [
			{
				product_id: product._id,
				name: product.name,
				price_kobo: product.price_kobo,
				weight_grams: product.weight_grams,
				is_fragile: false,
				is_oversize: false,
				quantity: 1,
			},
		],
		shipping_address: {
			state: "Lagos",
			city: "Ikeja",
			street: "12 Allen",
			phone: "+2348010000000",
		},
		pricing_snapshot: {
			items_subtotal_kobo: product.price_kobo,
			discounts_total_kobo: 0,
			shipping_fee_kobo: 0,
			tax_kobo: 0,
			grand_total_kobo: product.price_kobo,
		},
		snapshot_version: 1,
		status: "awaiting_payment",
		expires_at: new Date(Date.now() + 30 * 60 * 1000),
		paystack_reference: "ref_123",
		cart_updated_at: new Date(),
	});

	paystackService.verifyTransaction.mockResolvedValue({
		status: "success",
		amount: checkout.pricing_snapshot.grand_total_kobo,
		paid_at: new Date().toISOString(),
		reference: "ref_123",
	});

	const payload = {
		event: "charge.success",
		data: {
			reference: "ref_123",
		},
	};

	const rawBody = Buffer.from(JSON.stringify(payload));
	const signature = crypto
		.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
		.update(rawBody)
		.digest("hex");

	await request(app)
		.post("/api/payments/paystack/webhook")
		.set("x-paystack-signature", signature)
		.send(payload)
		.expect(200);

	await request(app)
		.post("/api/payments/paystack/webhook")
		.set("x-paystack-signature", signature)
		.send(payload)
		.expect(200);

	const orders = await Order.find({ "payment.reference": "ref_123" });
	expect(orders.length).toBe(1);
	expect(orders[0].totals.shipping_fee_kobo).toBe(0);
});
