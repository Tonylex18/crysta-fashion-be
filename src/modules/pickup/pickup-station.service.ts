import { z } from "zod";
import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";
import { INVALID_PHONE_MESSAGE, normalizeNigerianPhone } from "../../utils/phone";

// Pickup stations: parks where a logistics company receives parcels for shoppers to collect.
// Added and edited by admins; deactivated, never deleted, so past orders keep their station.
// A station's state must have a delivery fee on the shipping rates page (that fee is what the
// shopper pays), and is stored in the same form as ShippingRate.state (capitals).

export class StationError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly fields?: Record<string, string>,
	) {
		super(message);
	}
}

const CHECK_FIELDS = "Please check the highlighted fields.";
const text = (label: string, max: number) =>
	z
		.string({ error: `Enter the ${label}.` })
		.trim()
		.min(1, `Enter the ${label}.`)
		.max(max, `Keep the ${label} under ${max} characters.`);

// Nigeria, with a margin: a coordinate outside this box is a typo, not a park.
const latitude = z.number({ error: "Choose the place on the map." }).finite().min(3.5, "That point isn't in Nigeria.").max(14.5, "That point isn't in Nigeria.");
const longitude = z.number({ error: "Choose the place on the map." }).finite().min(2.5, "That point isn't in Nigeria.").max(15, "That point isn't in Nigeria.");
const phone = z
	.string({ error: INVALID_PHONE_MESSAGE })
	.transform((value, ctx) => {
		const normalized = normalizeNigerianPhone(value);
		if (!normalized) ctx.addIssue({ code: "custom", message: INVALID_PHONE_MESSAGE });
		return normalized ?? "";
	});
const placeId = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9_-]{1,300}$/, "That Google place doesn't look right. Search for it again.")
	.nullable()
	.optional();

const stationFields = {
	name: text("station name", 120),
	address: text("address", 300),
	state: text("state", 60),
	city: text("city or town", 80),
	latitude,
	longitude,
	googlePlaceId: placeId,
	logisticsName: text("logistics company", 120),
	logisticsPhone: phone,
};

export const createStationSchema = z.object(stationFields).strict();
export const updateStationSchema = z
	.object({ ...stationFields, isActive: z.boolean({ error: "Choose active or not." }) })
	.partial()
	.strict()
	.refine((value) => Object.keys(value).length > 0, { message: "Nothing to change." });

const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
	const result = schema.safeParse(body);
	if (!result.success) {
		const fields: Record<string, string> = {};
		for (const issue of result.error.issues) fields[issue.path.join(".") || "_"] ??= issue.message;
		throw new StationError(CHECK_FIELDS, 400, fields);
	}
	return result.data;
};

/** The state as shipping rates store it, if it has an active delivery fee; otherwise a field error. */
const rateState = async (state: string) => {
	const key = state.trim().toUpperCase();
	const rate = await prisma.shippingRate.findUnique({ where: { state: key } });
	if (!rate || !rate.isActive) {
		throw new StationError(CHECK_FIELDS, 400, { state: "Set a delivery fee for this state on the shipping rates page first." });
	}
	return rate.state;
};

const duplicatePlace = (error: unknown) =>
	error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
		? new StationError(CHECK_FIELDS, 409, { googlePlaceId: "This place is already a pickup station." })
		: error;

export const STATION_SELECT = {
	id: true,
	name: true,
	address: true,
	state: true,
	city: true,
	latitude: true,
	longitude: true,
	googlePlaceId: true,
	logisticsName: true,
	logisticsPhone: true,
	isActive: true,
	createdAt: true,
	updatedAt: true,
} as const;

/** Every station, active first, then by state and name. Optional filters: state, active. */
export const listStations = (filter: { state?: string; active?: boolean } = {}) =>
	prisma.pickupStation.findMany({
		where: {
			...(filter.state ? { state: filter.state.trim().toUpperCase() } : {}),
			...(filter.active === undefined ? {} : { isActive: filter.active }),
		},
		orderBy: [{ isActive: "desc" }, { state: "asc" }, { name: "asc" }],
		select: STATION_SELECT,
	});

export const createStation = async (body: unknown) => {
	const input = parse(createStationSchema, body);
	const state = await rateState(input.state);
	try {
		return await prisma.pickupStation.create({ data: { ...input, state, googlePlaceId: input.googlePlaceId ?? null }, select: STATION_SELECT });
	} catch (error) {
		throw duplicatePlace(error);
	}
};

/** Edits a station; `isActive: false` deactivates it (it stays on past orders). */
export const updateStation = async (id: string, body: unknown) => {
	const input = parse(updateStationSchema, body);
	const existing = await prisma.pickupStation.findUnique({ where: { id }, select: { id: true } });
	if (!existing) throw new StationError("We couldn't find that pickup station.", 404);
	const state = input.state === undefined ? undefined : await rateState(input.state);
	try {
		return await prisma.pickupStation.update({ where: { id }, data: { ...input, ...(state ? { state } : {}) }, select: STATION_SELECT });
	} catch (error) {
		throw duplicatePlace(error);
	}
};
