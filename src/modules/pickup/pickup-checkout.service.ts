import { prisma } from "../../utils/prisma";
import { INVALID_PHONE_MESSAGE, normalizeNigerianPhone } from "../../utils/phone";
import { getPickupFeeByState } from "../shipping/shipping.service";

// Pickup at checkout: the shopper picks an active station, and the delivery fee is always the
// station's state rate, worked out here on the server (never taken from the request).

export class PickupChoiceError extends Error {
	constructor(
		message: string,
		readonly status = 400,
		readonly fields?: Record<string, string>,
	) {
		super(message);
	}
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTACT_NAME_MAX = 100;

/** One message for unknown, inactive and unpriced stations, so ids can't be probed. */
export const STATION_UNAVAILABLE = "That pickup station isn't available. Please choose another.";

export type PickupChoice = { stationId: string; contactName: string; contactPhone: string; state?: string };

const PUBLIC_STATION_SELECT = {
	id: true,
	name: true,
	address: true,
	state: true,
	city: true,
	latitude: true,
	longitude: true,
	logisticsName: true,
} as const;

/** Checks the shape of { station_id, contact_name, contact_phone, state? }. */
export const parsePickupChoice = (body: unknown): PickupChoice => {
	const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const fields: Record<string, string> = {};

	const stationId = typeof input.station_id === "string" ? input.station_id.trim() : "";
	if (!UUID.test(stationId)) fields.station_id = "Choose a pickup station.";

	const contactName = typeof input.contact_name === "string" ? input.contact_name.trim() : "";
	if (!contactName) fields.contact_name = "Enter the name of the person collecting the order.";
	else if (contactName.length > CONTACT_NAME_MAX) fields.contact_name = `Keep the name under ${CONTACT_NAME_MAX} characters.`;
	else if (CONTROL_CHARS.test(contactName)) fields.contact_name = "Enter the name without special characters.";

	const contactPhone = normalizeNigerianPhone(input.contact_phone);
	if (!contactPhone) fields.contact_phone = INVALID_PHONE_MESSAGE;

	let state: string | undefined;
	if (input.state !== undefined && input.state !== null && input.state !== "") {
		if (typeof input.state !== "string" || input.state.length > 100) fields.state = "Choose a state.";
		else state = input.state.trim().toUpperCase();
	}

	if (Object.keys(fields).length > 0) {
		throw new PickupChoiceError("Please check the highlighted fields.", 400, fields);
	}
	return { stationId, contactName, contactPhone: contactPhone as string, state };
};

/**
 * The station and its fee, if the station exists, is active, is in the chosen state (when one is
 * given) and its state still has an active delivery rate. Otherwise a PickupChoiceError.
 */
export const resolvePickupStation = async (stationId: string, state?: string) => {
	const station = await prisma.pickupStation.findUnique({ where: { id: stationId } });
	if (!station || !station.isActive) {
		throw new PickupChoiceError(STATION_UNAVAILABLE, 400, { station_id: STATION_UNAVAILABLE });
	}
	if (state !== undefined && station.state !== state) {
		throw new PickupChoiceError("That pickup station isn't in the chosen state.", 400, { station_id: "Choose a station in the chosen state." });
	}
	const feeKobo = await getPickupFeeByState(station.state);
	if (feeKobo === null) {
		throw new PickupChoiceError(STATION_UNAVAILABLE, 400, { station_id: STATION_UNAVAILABLE });
	}
	return { station, feeKobo };
};

/**
 * Active stations grouped by state, each state with its delivery fee. States without an active
 * rate are left out (their stations can't be chosen). Sorted by state, then station name.
 */
export const listCheckoutStations = async () => {
	const stations = await prisma.pickupStation.findMany({
		where: { isActive: true },
		orderBy: [{ state: "asc" }, { name: "asc" }],
		select: PUBLIC_STATION_SELECT,
	});
	const byState = new Map<string, typeof stations>();
	for (const station of stations) {
		byState.set(station.state, [...(byState.get(station.state) ?? []), station]);
	}
	const states = [];
	for (const [state, list] of byState) {
		const feeKobo = await getPickupFeeByState(state);
		if (feeKobo === null) continue;
		states.push({
			state,
			fee_kobo: feeKobo,
			stations: list.map((s) => ({
				id: s.id,
				name: s.name,
				address: s.address,
				city: s.city,
				latitude: s.latitude,
				longitude: s.longitude,
				logistics_name: s.logisticsName,
			})),
		});
	}
	return states;
};
