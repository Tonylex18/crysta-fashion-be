import { Request, Response } from "express";
import { z } from "zod";
import { calculateDeliveryFee } from "./delivery.service";

const payloadSchema = z.object({
	customerState: z.string().min(2, "Customer state is required"),
	customerCity: z.string().min(2).optional(),
	coordinates: z
		.object({
			lat: z.number(),
			lng: z.number(),
		})
		.optional(),
	packageWeightKg: z.number().nonnegative().optional(),
	includeBreakdown: z.boolean().optional(),
});

export const getDeliveryQuote = async (req: Request, res: Response) => {
	try {
		const payload = payloadSchema.parse(req.body);
		const result = await calculateDeliveryFee(payload);

		return res.json({
			success: true,
			fee: result.fee,
			currency: result.currency,
			stateCode: result.stateCode,
			stateName: result.stateName,
			zone: result.zone,
			pricingType: result.pricingType,
			...(result.distanceKm !== undefined ? { distanceKm: result.distanceKm } : {}),
			...(payload.includeBreakdown ? { breakdown: result.breakdown } : {}),
		});
	} catch (error: any) {
		const message = error?.message || "Failed to calculate delivery fee";
		return res.status(400).json({
			success: false,
			message,
		});
	}
};
