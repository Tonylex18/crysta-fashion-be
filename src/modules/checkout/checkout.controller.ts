import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { paystackService } from "../payments/paystack.service";
import { ShippingConfigError, getDefaultShippingFee, getShippingFeeByState } from "../shipping/shipping.service";
import { getCurrentFlashSale, getProductPricing } from "../flash-sales/flash-sale.service";
import { isShopperVisible, SHOPPER_VISIBLE, WITH_CATEGORY_AND_PARENT } from "../products/product-visibility";
import { homeDeliveryEnabled } from "../../config/features";
import { logSafeFailure } from "../personalisation/safe-log";
import { parsePickupChoice, PickupChoiceError, resolvePickupStation } from "../pickup/pickup-checkout.service";

const CHECKOUT_EXPIRY_MINUTES = 30;
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type PricingSnapshot = {
	items_subtotal_kobo: number;
	discounts_total_kobo: number;
	shipping_fee_kobo: number;
	tax_kobo: number;
	grand_total_kobo: number;
};

type CheckoutItemSnapshot = {
	product_id: string;
	name: string;
	price_kobo: number;
	weight_grams: number;
	is_fragile: boolean;
	is_oversize: boolean;
	selected_size?: string;
	selected_color?: string;
	quantity: number;
};

const toApiStatus = (status: string) => status.toLowerCase();

/** A cart problem the shopper can fix (empty cart, hidden product, low stock); safe to show. */
class CheckoutCartError extends Error {}

const CHOOSE_STATION = "Choose a pickup station.";

// Flash-sale discounts are applied once, in each line's price_kobo, so items_subtotal_kobo is
// already what the customer pays for the items. discounts_total_kobo only records the savings
// for display and must never be subtracted again.
const computeGrandTotalKobo = (
	pricing: Pick<PricingSnapshot, "items_subtotal_kobo" | "shipping_fee_kobo" | "tax_kobo">
) => pricing.items_subtotal_kobo + pricing.shipping_fee_kobo + pricing.tax_kobo;

const mapPricingSnapshot = (pricing: any): PricingSnapshot => ({
	items_subtotal_kobo: pricing.itemsSubtotalKobo,
	discounts_total_kobo: pricing.discountsTotalKobo,
	shipping_fee_kobo: pricing.shippingFeeKobo,
	tax_kobo: pricing.taxKobo,
	grand_total_kobo: pricing.grandTotalKobo,
});

const buildCartSnapshot = async (userId: string) => {
	const cart = await prisma.cart.findUnique({
		where: { userId },
		include: {
			items: {
				include: {
					product: { include: WITH_CATEGORY_AND_PARENT },
				},
			},
		},
	});

	if (!cart || cart.items.length === 0) {
		throw new CheckoutCartError("Cart is empty");
	}

	const snapshot: CheckoutItemSnapshot[] = [];
	let discountsTotalKobo = 0;
	const flashSale = await getCurrentFlashSale();

	for (const item of cart.items) {
		const product = item.product;
		if (!product) {
			throw new CheckoutCartError("Product no longer exist!");
		}
		if (!isShopperVisible(product)) {
			throw new CheckoutCartError(`${product.name} is no longer available. Remove it from your cart to continue.`);
		}
		if (product.stock < item.quantity) {
			throw new CheckoutCartError(`Insufficient stock for ${product.name}`);
		}

		const pricing = getProductPricing(product, flashSale);
		const priceKobo = pricing.displayPriceKobo;

		if (!Number.isFinite(priceKobo)) {
			throw new CheckoutCartError(`Invalid price for ${product.name}`);
		}

		discountsTotalKobo += Math.max(0, pricing.basePriceKobo - priceKobo) * item.quantity;

		snapshot.push({
			product_id: product.id,
			name: product.name,
			price_kobo: priceKobo,
			weight_grams: product.weightGrams || 0,
			is_fragile: Boolean(product.isFragile),
			is_oversize: Boolean(product.isOversize),
			selected_size: item.selectedSize ?? undefined,
			selected_color: item.selectedColor ?? undefined,
			quantity: item.quantity,
		});
	}

	const subtotal = snapshot.reduce(
		(total, item) => total + item.price_kobo * item.quantity,
		0
	);

	const shippingFee = await getDefaultShippingFee();
	const taxKobo = 0;

	return {
		cart,
		snapshot,
		pricing: {
			items_subtotal_kobo: subtotal,
			discounts_total_kobo: discountsTotalKobo,
			shipping_fee_kobo: shippingFee,
			tax_kobo: taxKobo,
			grand_total_kobo: computeGrandTotalKobo({
				items_subtotal_kobo: subtotal,
				shipping_fee_kobo: shippingFee,
				tax_kobo: taxKobo,
			}),
		},
	};
};

const isCheckoutExpired = (checkout: { expiresAt: Date }) => {
	return new Date(checkout.expiresAt).getTime() < Date.now();
};

const persistUserAddress = async (
	userId: string,
	address: { state: string; city: string; street: string; landmark?: string; phone: string }
) => {
	try {
		const normalizedLandmark = address.landmark || null;
		const existing = await prisma.address.findFirst({
			where: {
				userId,
				state: address.state,
				city: address.city,
				street: address.street,
				phone: address.phone,
				landmark: normalizedLandmark,
			},
		});

			await prisma.$transaction(async (tx: any) => {
			await tx.address.updateMany({
				where: { userId },
				data: { isDefault: false },
			});

			if (existing) {
				await tx.address.update({
					where: { id: existing.id },
					data: {
						state: address.state,
						city: address.city,
						street: address.street,
						landmark: normalizedLandmark,
						phone: address.phone,
						isDefault: true,
					},
				});
			} else {
				await tx.address.create({
					data: {
						userId,
						state: address.state,
						city: address.city,
						street: address.street,
						landmark: normalizedLandmark,
						phone: address.phone,
						isDefault: true,
					},
				});
			}
		});
	} catch {
		// Address persistence should not block checkout
	}
};

export const startCheckout = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { cart, snapshot, pricing } = await buildCartSnapshot(userId);
		const expiresAt = new Date(Date.now() + CHECKOUT_EXPIRY_MINUTES * 60 * 1000);

		const checkout = await prisma.checkout.create({
			data: {
				userId,
				status: "AWAITING_ADDRESS",
				snapshotVersion: 1,
				cartUpdatedAt: cart.updatedAt,
				expiresAt,
				items: {
					create: snapshot.map((item) => ({
						productId: item.product_id,
						name: item.name,
						priceKobo: item.price_kobo,
						weightGrams: item.weight_grams,
						isFragile: item.is_fragile,
						isOversize: item.is_oversize,
						selectedSize: item.selected_size,
						selectedColor: item.selected_color,
						quantity: item.quantity,
					})),
				},
				pricing: {
					create: {
						itemsSubtotalKobo: pricing.items_subtotal_kobo,
						discountsTotalKobo: pricing.discounts_total_kobo,
						shippingFeeKobo: pricing.shipping_fee_kobo,
						taxKobo: pricing.tax_kobo,
						grandTotalKobo: pricing.grand_total_kobo,
					},
				},
			},
			include: { pricing: true },
		});

		return res.status(201).json({
			checkout_id: checkout.id,
			checkout_status: toApiStatus(checkout.status),
			pricing_snapshot: pricing,
			snapshot_version: checkout.snapshotVersion,
		});
	} catch (error: any) {
		if (error instanceof ShippingConfigError) {
			return res.status(400).json({ error: "Shipping not configured" });
		}
		return res.status(400).json({ message: error.message || "Failed to start checkout" });
	}
};

const ADDRESS_LIMITS = { street: 200, landmark: 200 } as const;

const trimmedText = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * Matches the state and city against the seeded State/City tables (case-insensitive) and
 * returns their stored names, so shipping fees and orders always use a real location.
 */
const resolveDeliveryLocation = async (stateInput: string, cityInput: string) => {
	const state = await prisma.state.findFirst({
		where: { name: { equals: stateInput, mode: "insensitive" } },
		select: { id: true, name: true },
	});
	if (!state) {
		return { error: "Unknown state. Choose a state from the list." } as const;
	}
	const city = await prisma.city.findFirst({
		where: { stateId: state.id, name: { equals: cityInput, mode: "insensitive" } },
		select: { name: true },
	});
	if (!city) {
		return { error: `Unknown city for ${state.name}. Choose a city from the list.` } as const;
	}
	return { state: state.name, city: city.name } as const;
};

export const setCheckoutAddress = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		// Pickup-only for now: the address code below stays for when home delivery returns.
		if (!homeDeliveryEnabled()) {
			return res.status(400).json({ message: "Home delivery isn't available. Please choose a pickup station." });
		}

		const { id } = req.params;
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid checkout id" });
		}

		const body = req.body ?? {};
		const stateInput = trimmedText(body.state);
		const cityInput = trimmedText(body.city);
		const street = trimmedText(body.street);
		const landmark = trimmedText(body.landmark) || undefined;
		const phone = trimmedText(typeof body.phone === "number" ? String(body.phone) : body.phone);

		if (!stateInput || !cityInput || !street || !phone) {
			return res.status(400).json({ message: "State, city, street and phone are required" });
		}

		if (street.length > ADDRESS_LIMITS.street || (landmark?.length ?? 0) > ADDRESS_LIMITS.landmark) {
			return res.status(400).json({
				message: `Street and landmark must be at most ${ADDRESS_LIMITS.street} characters`,
			});
		}

		const phoneRegex = /^\+?\d{7,15}$/;
		if (!phoneRegex.test(phone)) {
			return res.status(400).json({ message: "Invalid phone number" });
		}

		const location = await resolveDeliveryLocation(stateInput, cityInput);
		if ("error" in location) {
			return res.status(400).json({ message: location.error });
		}
		const { state, city } = location;

		const checkout = await prisma.checkout.findFirst({
			where: { id, userId },
			include: { pricing: true, shippingAddress: true, pickup: true },
		});
		if (!checkout) {
			return res.status(404).json({ message: "Checkout not found" });
		}

		if (isCheckoutExpired(checkout)) {
			await prisma.checkout.update({
				where: { id: checkout.id },
				data: { status: "EXPIRED" },
			});
			return res.status(400).json({ message: "Checkout expired" });
		}

		const { cart, snapshot, pricing } = await buildCartSnapshot(userId);

		const shippingFee = await getShippingFeeByState(state);
		const pricingSnapshot: PricingSnapshot = {
			...pricing,
			shipping_fee_kobo: shippingFee,
			grand_total_kobo: computeGrandTotalKobo({ ...pricing, shipping_fee_kobo: shippingFee }),
		};

		const updatedCheckout = await prisma.checkout.update({
			where: { id: checkout.id },
			data: {
				cartUpdatedAt: cart.updatedAt,
				snapshotVersion: checkout.snapshotVersion + 1,
				status: "AWAITING_PAYMENT",
				paystackReference: null,
				paystackAuthorizationUrl: null,
				paystackAccessCode: null,
				paystackInitSnapshotVersion: null,
				items: {
					deleteMany: {},
					create: snapshot.map((item) => ({
						productId: item.product_id,
						name: item.name,
						priceKobo: item.price_kobo,
						weightGrams: item.weight_grams,
						isFragile: item.is_fragile,
						isOversize: item.is_oversize,
						selectedSize: item.selected_size,
						selectedColor: item.selected_color,
						quantity: item.quantity,
					})),
				},
				pricing: {
					upsert: {
						create: {
							itemsSubtotalKobo: pricingSnapshot.items_subtotal_kobo,
							discountsTotalKobo: pricingSnapshot.discounts_total_kobo,
							shippingFeeKobo: pricingSnapshot.shipping_fee_kobo,
							taxKobo: pricingSnapshot.tax_kobo,
							grandTotalKobo: pricingSnapshot.grand_total_kobo,
						},
						update: {
							itemsSubtotalKobo: pricingSnapshot.items_subtotal_kobo,
							discountsTotalKobo: pricingSnapshot.discounts_total_kobo,
							shippingFeeKobo: pricingSnapshot.shipping_fee_kobo,
							taxKobo: pricingSnapshot.tax_kobo,
							grandTotalKobo: pricingSnapshot.grand_total_kobo,
						},
					},
				},
				shippingAddress: {
					upsert: {
						create: { state, city, street, landmark, phone },
						update: { state, city, street, landmark, phone },
					},
				},
				// One delivery method per checkout: an address replaces a chosen station.
				...(checkout.pickup ? { pickup: { delete: true } } : {}),
			},
			include: { pricing: true },
		});

		await persistUserAddress(userId, { state, city, street, landmark, phone });

		return res.status(200).json({
			available_shipping_options: [
				{
					option_id: "standard",
					service_type: "standard",
					price_kobo: shippingFee,
					eta_min_days: 1,
					eta_max_days: 3,
					zone_name: "standard",
				},
			],
			checkout: {
				id: updatedCheckout.id,
				status: toApiStatus(updatedCheckout.status),
				pricing_snapshot: pricingSnapshot,
				snapshot_version: updatedCheckout.snapshotVersion,
			},
		});
	} catch (error: any) {
		if (error instanceof ShippingConfigError) {
			return res.status(400).json({ error: "Shipping not configured" });
		}
		return res.status(400).json({ message: error.message || "Failed to set address" });
	}
};

/**
 * POST /api/checkout/:id/pickup { station_id, contact_name, contact_phone, state? }
 * Chooses the pickup station and who collects. The delivery fee is the station's state rate,
 * worked out here: any fee or total in the request is ignored. Unknown, inactive or unpriced
 * stations, and a station outside the chosen state, are refused and leave the checkout as it was.
 */
export const setCheckoutPickup = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { id } = req.params;
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid checkout id" });
		}

		const choice = parsePickupChoice(req.body);

		const checkout = await prisma.checkout.findFirst({
			where: { id, userId },
			include: { shippingAddress: true },
		});
		if (!checkout) {
			return res.status(404).json({ message: "Checkout not found" });
		}

		if (isCheckoutExpired(checkout)) {
			await prisma.checkout.update({
				where: { id: checkout.id },
				data: { status: "EXPIRED" },
			});
			return res.status(400).json({ message: "Checkout expired" });
		}

		const { station, feeKobo } = await resolvePickupStation(choice.stationId, choice.state);
		const { cart, snapshot, pricing } = await buildCartSnapshot(userId);

		const pricingSnapshot: PricingSnapshot = {
			...pricing,
			shipping_fee_kobo: feeKobo,
			grand_total_kobo: computeGrandTotalKobo({ ...pricing, shipping_fee_kobo: feeKobo }),
		};
		const pricingData = {
			itemsSubtotalKobo: pricingSnapshot.items_subtotal_kobo,
			discountsTotalKobo: pricingSnapshot.discounts_total_kobo,
			shippingFeeKobo: pricingSnapshot.shipping_fee_kobo,
			taxKobo: pricingSnapshot.tax_kobo,
			grandTotalKobo: pricingSnapshot.grand_total_kobo,
		};
		const pickupData = { stationId: station.id, contactName: choice.contactName, contactPhone: choice.contactPhone };

		const updatedCheckout = await prisma.checkout.update({
			where: { id: checkout.id },
			data: {
				cartUpdatedAt: cart.updatedAt,
				snapshotVersion: checkout.snapshotVersion + 1,
				status: "AWAITING_PAYMENT",
				paystackReference: null,
				paystackAuthorizationUrl: null,
				paystackAccessCode: null,
				paystackInitSnapshotVersion: null,
				items: {
					deleteMany: {},
					create: snapshot.map((item) => ({
						productId: item.product_id,
						name: item.name,
						priceKobo: item.price_kobo,
						weightGrams: item.weight_grams,
						isFragile: item.is_fragile,
						isOversize: item.is_oversize,
						selectedSize: item.selected_size,
						selectedColor: item.selected_color,
						quantity: item.quantity,
					})),
				},
				pricing: { upsert: { create: pricingData, update: pricingData } },
				pickup: { upsert: { create: pickupData, update: pickupData } },
				// One delivery method per checkout: a station replaces an earlier address.
				...(checkout.shippingAddress ? { shippingAddress: { delete: true } } : {}),
			},
		});

		return res.status(200).json({
			checkout: {
				id: updatedCheckout.id,
				status: toApiStatus(updatedCheckout.status),
				pricing_snapshot: pricingSnapshot,
				snapshot_version: updatedCheckout.snapshotVersion,
				pickup: {
					station_id: station.id,
					station_name: station.name,
					station_address: station.address,
					state: station.state,
					city: station.city,
					latitude: station.latitude,
					longitude: station.longitude,
					logistics_name: station.logisticsName,
					contact_name: choice.contactName,
					contact_phone: choice.contactPhone,
				},
			},
		});
	} catch (error) {
		if (error instanceof PickupChoiceError) {
			return res.status(error.status).json({ message: error.message, ...(error.fields ? { fields: error.fields } : {}) });
		}
		if (error instanceof CheckoutCartError) {
			return res.status(400).json({ message: error.message });
		}
		if (error instanceof ShippingConfigError) {
			return res.status(400).json({ message: "Pickup delivery isn't available right now." });
		}
		logSafeFailure("Checkout pickup", error);
		return res.status(500).json({ message: "We couldn't save your pickup station right now." });
	}
};

export const selectShippingOption = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		if (!userId) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { id } = req.params;
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid checkout id" });
		}

		const checkout = await prisma.checkout.findFirst({
			where: { id, userId },
			include: { pricing: true, shippingAddress: true, pickup: true },
		});
		if (!checkout) {
			return res.status(404).json({ message: "Checkout not found" });
		}

		if (isCheckoutExpired(checkout)) {
			await prisma.checkout.update({
				where: { id: checkout.id },
				data: { status: "EXPIRED" },
			});
			return res.status(400).json({ message: "Checkout expired" });
		}

		if (!checkout.pickup) {
			if (!homeDeliveryEnabled()) {
				return res.status(400).json({ message: CHOOSE_STATION });
			}
			if (!checkout.shippingAddress) {
				return res.status(400).json({ message: "Shipping address is required" });
			}
		}

		const cart = await prisma.cart.findUnique({ where: { userId } });
		if (!cart) {
			return res.status(400).json({ message: "Cart not found" });
		}
		if (checkout.cartUpdatedAt && cart.updatedAt.getTime() !== checkout.cartUpdatedAt.getTime()) {
			return res.status(409).json({ message: "Cart changed. Please reprice checkout." });
		}

		if (!checkout.pricing) {
			return res.status(400).json({ message: "Pricing snapshot missing" });
		}

		// Pickup: the station's state rate (the station must still be open). Otherwise the address state.
		const shippingFee = checkout.pickup
			? (await resolvePickupStation(checkout.pickup.stationId)).feeKobo
			: await getShippingFeeByState(checkout.shippingAddress!.state);
		const pricingSnapshot = {
			...mapPricingSnapshot(checkout.pricing),
			shipping_fee_kobo: shippingFee,
		};

		pricingSnapshot.grand_total_kobo = computeGrandTotalKobo(pricingSnapshot);

		const updatedCheckout = await prisma.checkout.update({
			where: { id: checkout.id },
			data: {
				paystackReference: null,
				paystackAuthorizationUrl: null,
				paystackAccessCode: null,
				paystackInitSnapshotVersion: null,
				snapshotVersion: checkout.snapshotVersion + 1,
				status: "AWAITING_PAYMENT",
				pricing: {
					update: {
						shippingFeeKobo: pricingSnapshot.shipping_fee_kobo,
						grandTotalKobo: pricingSnapshot.grand_total_kobo,
					},
				},
			},
			include: { pricing: true },
		});

		return res.status(200).json({
			checkout: {
				id: updatedCheckout.id,
				status: toApiStatus(updatedCheckout.status),
				pricing_snapshot: pricingSnapshot,
				snapshot_version: updatedCheckout.snapshotVersion,
			},
		});
	} catch (error: any) {
		if (error instanceof PickupChoiceError) {
			return res.status(error.status).json({ message: error.message, ...(error.fields ? { fields: error.fields } : {}) });
		}
		if (error instanceof ShippingConfigError) {
			return res.status(400).json({ error: "Shipping not configured" });
		}
		return res.status(400).json({ message: error.message || "Failed to select shipping" });
	}
};

export const initializePayment = async (req: Request, res: Response) => {
	try {
		const userId = req.user?.id;
		const userEmail = req.user?.email;
		if (!userId || !userEmail) {
			return res.status(401).json({ message: "Unauthorized" });
		}

		const { id } = req.params;
		if (!uuidRegex.test(id)) {
			return res.status(400).json({ message: "Invalid checkout id" });
		}

		const checkout = await prisma.checkout.findFirst({
			where: { id, userId },
			include: { pricing: true, shippingAddress: true, pickup: true },
		});
		if (!checkout) {
			return res.status(404).json({ message: "Checkout not found" });
		}

		if (isCheckoutExpired(checkout)) {
			await prisma.checkout.update({
				where: { id: checkout.id },
				data: { status: "EXPIRED" },
			});
			return res.status(400).json({ message: "Checkout expired" });
		}

		if (!checkout.pickup) {
			if (!homeDeliveryEnabled()) {
				return res.status(400).json({ message: CHOOSE_STATION });
			}
			if (!checkout.shippingAddress) {
				return res.status(400).json({ message: "Shipping address required" });
			}
		}

		if (checkout.status !== "AWAITING_PAYMENT") {
			return res.status(400).json({ message: "Checkout not ready for payment" });
		}

		const cart = await prisma.cart.findUnique({ where: { userId } });
		if (!cart) {
			return res.status(400).json({ message: "Cart not found" });
		}

		if (checkout.cartUpdatedAt && cart.updatedAt.getTime() !== checkout.cartUpdatedAt.getTime()) {
			return res.status(409).json({ message: "Cart changed. Please reprice checkout." });
		}

		// A product, or its category, may have been hidden after the checkout was priced (the cart itself is unchanged).
		const hiddenItem = await prisma.cartItem.findFirst({
			where: { cartId: cart.id, product: { NOT: SHOPPER_VISIBLE } },
			select: { product: { select: { name: true } } },
		});
		if (hiddenItem) {
			return res.status(400).json({
				message: `${hiddenItem.product.name} is no longer available. Remove it from your cart to continue.`,
			});
		}

		// The station may have closed, or its state's fee changed, since it was chosen: never charge
		// a stale fee. Checked before reusing an earlier Paystack link too.
		if (checkout.pickup) {
			const { feeKobo } = await resolvePickupStation(checkout.pickup.stationId);
			if (!checkout.pricing || checkout.pricing.shippingFeeKobo !== feeKobo) {
				return res.status(409).json({ message: "The delivery fee has changed. Please choose your pickup station again." });
			}
		}

		if (
			checkout.paystackReference &&
			checkout.paystackAuthorizationUrl &&
			checkout.paystackInitSnapshotVersion === checkout.snapshotVersion
		) {
			return res.status(200).json({
				authorization_url: checkout.paystackAuthorizationUrl,
				reference: checkout.paystackReference,
			});
		}

		if (!checkout.pricing) {
			return res.status(400).json({ message: "Pricing snapshot missing" });
		}

		const reference = `CHK_${checkout.id}_${Date.now()}`;
		const initResponse = await paystackService.initializeTransaction({
			email: userEmail,
			amount_kobo: checkout.pricing.grandTotalKobo,
			reference,
			metadata: {
				checkout_id: checkout.id,
				user_id: userId,
			},
		});

		await prisma.checkout.update({
			where: { id: checkout.id },
			data: {
				paystackReference: initResponse.reference,
				paystackAuthorizationUrl: initResponse.authorization_url,
				paystackAccessCode: initResponse.access_code,
				paystackInitSnapshotVersion: checkout.snapshotVersion,
			},
		});

		return res.status(200).json({
			authorization_url: initResponse.authorization_url,
			reference: initResponse.reference,
		});
	} catch (error: any) {
		if (error instanceof PickupChoiceError) {
			return res.status(error.status).json({ message: error.message, ...(error.fields ? { fields: error.fields } : {}) });
		}
		return res.status(400).json({ message: error.message || "Failed to initialize payment" });
	}
};
