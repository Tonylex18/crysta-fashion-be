import dotenv from "dotenv";
import mongoose from "mongoose";
import DeliveryPricing from "../models/DeliveryPricing";
import StoreLocation from "../models/StoreLocation";

dotenv.config();

type DeliverySeed = {
	stateCode: string;
	stateName: string;
	zone: string;
	pricingType: "distance" | "flat" | "weight_tier";
	baseFee: number;
	perKmRate?: number;
	minFee: number;
	maxFee?: number;
	maxDistanceKm?: number;
	maxWeightKg?: number;
	weightTiers?: { minKg: number; maxKg: number; fee: number }[];
	weightSurcharges?: { minKg: number; maxKg: number; addFee: number }[];
	aliases?: string[];
	isActive?: boolean;
};

const deliverySeeds: DeliverySeed[] = [
	{
		stateCode: "FCT",
		stateName: "Federal Capital Territory",
		zone: "North Central",
		pricingType: "distance",
		baseFee: 1500,
		perKmRate: 120,
		minFee: 1500,
		maxFee: 8000,
		maxDistanceKm: 60,
		maxWeightKg: 20,
		weightSurcharges: [
			{ minKg: 5, maxKg: 10, addFee: 500 },
			{ minKg: 10, maxKg: 20, addFee: 1000 },
		],
		aliases: ["Abuja", "FCT", "Federal Capital Territory"],
		isActive: true,
	},
	{
		stateCode: "LA",
		stateName: "Lagos",
		zone: "South West",
		pricingType: "weight_tier",
		baseFee: 0,
		minFee: 6000,
		maxFee: 18000,
		maxWeightKg: 25,
		weightTiers: [
			{ minKg: 0, maxKg: 5, fee: 6000 },
			{ minKg: 5, maxKg: 10, fee: 8000 },
			{ minKg: 10, maxKg: 20, fee: 12000 },
			{ minKg: 20, maxKg: 25, fee: 18000 },
		],
		aliases: ["Lagos State", "LA"],
		isActive: true,
	},
	{
		stateCode: "RI",
		stateName: "Rivers",
		zone: "South South",
		pricingType: "flat",
		baseFee: 9000,
		minFee: 9000,
		maxFee: 15000,
		maxWeightKg: 20,
		weightSurcharges: [{ minKg: 10, maxKg: 20, addFee: 1500 }],
		aliases: ["Rivers State", "Port Harcourt"],
		isActive: true,
	},
	{
		stateCode: "KD",
		stateName: "Kaduna",
		zone: "North West",
		pricingType: "flat",
		baseFee: 7000,
		minFee: 7000,
		maxFee: 12000,
		maxWeightKg: 15,
		aliases: ["Kaduna State"],
		isActive: true,
	},
];

const storeLocationSeed = {
	name: "Abuja Main Store",
	address: "Central Business District, Abuja, FCT, Nigeria",
	stateCode: "FCT",
	city: "Abuja",
	coordinates: { lat: 9.05785, lng: 7.49508 },
	isActive: true,
};

async function upsertDeliveryPricing(seed: DeliverySeed) {
	const existing = await DeliveryPricing.findOne({ stateCode: seed.stateCode });
	if (existing) {
		existing.set(seed);
		return existing.save();
	}
	const created = new DeliveryPricing(seed);
	return created.save();
}

async function ensureStoreLocation() {
	const existingByName = await StoreLocation.findOne({ name: storeLocationSeed.name });
	if (existingByName) {
		existingByName.set(storeLocationSeed);
		return existingByName.save();
	}

	const existingActive = await StoreLocation.findOne({ isActive: true, stateCode: "FCT" });
	if (existingActive) {
		return existingActive;
	}

	const created = new StoreLocation(storeLocationSeed);
	return created.save();
}

async function run() {
	const mongoUri = process.env.MONGODB_URI;
	if (!mongoUri) {
		throw new Error("MONGODB_URI is required to seed delivery pricing.");
	}

	await mongoose.connect(mongoUri);

	const results = [];
	for (const seed of deliverySeeds) {
		const record = await upsertDeliveryPricing(seed);
		results.push(record.stateCode);
	}

	const store = await ensureStoreLocation();

	console.log("Seeded delivery pricing for states:", results.join(", "));
	console.log("Active store location:", store.name);
	await mongoose.disconnect();
}

run().catch((error) => {
	console.error("Delivery seeding failed:", error);
	process.exitCode = 1;
});
