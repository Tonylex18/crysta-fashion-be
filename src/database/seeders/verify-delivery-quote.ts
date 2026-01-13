// Use requires so dotenv runs before app/module imports.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require("dotenv").config();
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mongoose = require("mongoose");
// supertest types are not installed; require keeps this script self-contained.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request = require("supertest");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../../app");

async function run() {
	const mongoUri = process.env.MONGODB_URI;
	if (!mongoUri) {
		throw new Error("MONGODB_URI is required to verify delivery quote endpoint.");
	}

	console.log("Connecting to MongoDB...");
	if (mongoose.connection.readyState === 0) {
		await mongoose.connect(mongoUri);
	} else if (mongoose.connection.readyState === 2) {
		await mongoose.connection.asPromise();
	}
	console.log("MongoDB connected.");

	console.log("Requesting /api/delivery/quote...");
	const response = await request(app)
		.post("/api/delivery/quote")
		.send({
			customerState: "FCT",
			customerCity: "Abuja",
			coordinates: { lat: 9.05785, lng: 7.49508 },
			packageWeightKg: 3.2,
			includeBreakdown: true,
		});

	console.log("Response received.");
	console.log("Status:", response.status);
	console.log("Body:", JSON.stringify(response.body, null, 2));

	await mongoose.disconnect();
}

run().catch((error) => {
	console.error("Delivery quote verification failed:", error);
	process.exitCode = 1;
});
