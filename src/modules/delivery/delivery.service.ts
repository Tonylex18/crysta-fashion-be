import DeliveryPricing, { IWeightSurcharge, IWeightTier } from "../../database/models/DeliveryPricing";
import StoreLocation from "../../database/models/StoreLocation";

export type Coordinates = {
	lat: number;
	lng: number;
};

export type DeliveryFeeInput = {
	customerState: string;
	customerCity?: string;
	coordinates?: Coordinates;
	packageWeightKg?: number;
};

export type DeliveryFeeBreakdown = {
	baseFee: number;
	distanceFee?: number;
	weightFee?: number;
	minFee: number;
	maxFee?: number;
};

export type DeliveryFeeResult = {
	fee: number;
	currency: "NGN";
	stateCode: string;
	stateName: string;
	zone: string;
	pricingType: "distance" | "flat" | "weight_tier";
	distanceKm?: number;
	weightKg?: number;
	breakdown?: DeliveryFeeBreakdown;
};

const FCT_STATE_CODE = "FCT";
const EARTH_RADIUS_KM = 6371;

const normalizeKey = (value: string) => value.trim().toLowerCase();
const toRadians = (value: number) => (value * Math.PI) / 180;

// Haversine formula for distance in km (used only for FCT local deliveries).
const haversineDistanceKm = (from: Coordinates, to: Coordinates) => {
	const dLat = toRadians(to.lat - from.lat);
	const dLng = toRadians(to.lng - from.lng);
	const lat1 = toRadians(from.lat);
	const lat2 = toRadians(to.lat);

	const a =
		Math.sin(dLat / 2) * Math.sin(dLat / 2) +
		Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
	const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	return EARTH_RADIUS_KM * c;
};

const roundFee = (value: number) => Math.round(value);

const applyMinMax = (fee: number, minFee: number, maxFee?: number) => {
	let adjusted = Math.max(fee, minFee);
	if (typeof maxFee === "number") {
		adjusted = Math.min(adjusted, maxFee);
	}
	return adjusted;
};

const validateCoordinates = (coords: Coordinates) => {
	if (!Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) {
		throw new Error("Coordinates must be valid numbers.");
	}
	if (coords.lat < -90 || coords.lat > 90 || coords.lng < -180 || coords.lng > 180) {
		throw new Error("Coordinates are out of range.");
	}
};

const resolveWeightTier = (tiers: IWeightTier[] | undefined, weightKg: number | undefined) => {
	if (!tiers || tiers.length === 0 || typeof weightKg !== "number") return undefined;
	return tiers.find((tier) => weightKg >= tier.minKg && weightKg <= tier.maxKg);
};

const resolveWeightSurcharge = (surcharges: IWeightSurcharge[] | undefined, weightKg: number | undefined) => {
	if (!surcharges || surcharges.length === 0 || typeof weightKg !== "number") return undefined;
	return surcharges.find((tier) => weightKg >= tier.minKg && weightKg <= tier.maxKg);
};

export async function calculateDeliveryFee(input: DeliveryFeeInput): Promise<DeliveryFeeResult> {
	const normalizedState = normalizeKey(input.customerState);
	if (!normalizedState) {
		throw new Error("Customer state is required.");
	}

	const pricing = await DeliveryPricing.findOne({ searchKeys: normalizedState, isActive: true }).lean();
	if (!pricing) {
		throw new Error("Unsupported delivery state.");
	}

	const weightKg = typeof input.packageWeightKg === "number" ? input.packageWeightKg : undefined;
	if (typeof weightKg === "number" && weightKg < 0) {
		throw new Error("Package weight must be a positive number.");
	}
	if (typeof pricing.maxWeightKg === "number" && typeof weightKg === "number" && weightKg > pricing.maxWeightKg) {
		throw new Error("Package weight exceeds the allowed limit.");
	}

	// Local (FCT) delivery: distance-based pricing with Haversine only.
	if (pricing.stateCode === FCT_STATE_CODE) {
		if (pricing.pricingType !== "distance") {
			throw new Error("FCT pricing must use distance-based rules.");
		}
		if (!input.coordinates) {
			throw new Error("Coordinates are required for FCT deliveries.");
		}

		validateCoordinates(input.coordinates);

		const storeLocation = await StoreLocation.findOne({ isActive: true }).sort({ updatedAt: -1 }).lean();
		if (!storeLocation) {
			throw new Error("Store location is not configured.");
		}

		const distanceKm = haversineDistanceKm(storeLocation.coordinates, input.coordinates);
		if (typeof pricing.maxDistanceKm === "number" && distanceKm > pricing.maxDistanceKm) {
			throw new Error("Delivery address exceeds the maximum FCT delivery radius.");
		}

		const perKmRate = pricing.perKmRate || 0;
		const distanceFee = distanceKm * perKmRate;
		const weightSurcharge = resolveWeightSurcharge(pricing.weightSurcharges, weightKg);
		const weightFee = weightSurcharge?.addFee || 0;

		let fee = pricing.baseFee + distanceFee + weightFee;
		fee = applyMinMax(fee, pricing.minFee, pricing.maxFee);
		fee = roundFee(fee);

		return {
			fee,
			currency: "NGN",
			stateCode: pricing.stateCode,
			stateName: pricing.stateName,
			zone: pricing.zone,
			pricingType: pricing.pricingType,
			distanceKm: Number(distanceKm.toFixed(3)),
			weightKg,
			breakdown: {
				baseFee: pricing.baseFee,
				distanceFee,
				weightFee,
				minFee: pricing.minFee,
				maxFee: pricing.maxFee,
			},
		};
	}

	// Inter-state delivery: strictly state/zonal pricing (no per-kilometer logic).
	if (pricing.pricingType === "distance") {
		throw new Error("Distance pricing is only allowed for FCT deliveries.");
	}

	let baseFee = pricing.baseFee;
	if (pricing.pricingType === "weight_tier") {
		if (typeof weightKg !== "number") {
			throw new Error("Package weight is required for this destination.");
		}
		const tier = resolveWeightTier(pricing.weightTiers, weightKg);
		if (!tier) {
			throw new Error("Package weight exceeds configured tiers.");
		}
		baseFee = tier.fee;
	}

	const weightSurcharge = resolveWeightSurcharge(pricing.weightSurcharges, weightKg);
	const weightFee = weightSurcharge?.addFee || 0;

	let fee = baseFee + weightFee;
	fee = applyMinMax(fee, pricing.minFee, pricing.maxFee);
	fee = roundFee(fee);

	return {
		fee,
		currency: "NGN",
		stateCode: pricing.stateCode,
		stateName: pricing.stateName,
		zone: pricing.zone,
		pricingType: pricing.pricingType,
		weightKg,
		breakdown: {
			baseFee,
			weightFee,
			minFee: pricing.minFee,
			maxFee: pricing.maxFee,
		},
	};
}
