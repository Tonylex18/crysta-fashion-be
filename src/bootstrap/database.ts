import { Application } from "express";
import logger from "../utils/logging";
import { prisma } from "../utils/prisma";
import { ensureShippingSettings } from "../modules/shipping/shipping.service";

const handleDBConnect = async (_app: Application) => {
	try {
		await prisma.$connect();
		await ensureShippingSettings();
		logger.general.info("connected to Postgres successfully.");
	} catch (err) {
		logger.general.error("Database connection error:", err);
	}
};

export default handleDBConnect;
