import { maskPhone } from "../phone";
import { phoneVerificationEnabled } from "../../config/features";

/**
 * Sends a text message through Termii (https://developers.termii.com/messaging-api).
 *
 * Needs TERMII_API_KEY and TERMII_SENDER_ID (an approved sender ID). TERMII_BASE_URL is the
 * account's API base URL from the Termii dashboard (default https://api.ng.termii.com).
 * Outside production, with no key set, the message is printed to the console instead, so
 * phone verification can be tried locally without sending real SMS.
 *
 * Refuses to send anything while PHONE_VERIFICATION_ENABLED is off (no request is made).
 *
 * `to` is in +234XXXXXXXXXX form. Throws if the message wasn't accepted; error messages never
 * include the API key or the message text.
 */
export const sendSms = async (to: string, text: string): Promise<void> => {
	if (!phoneVerificationEnabled()) {
		throw new Error("SMS is switched off (PHONE_VERIFICATION_ENABLED is not true)");
	}
	const apiKey = process.env.TERMII_API_KEY?.trim();
	const senderId = process.env.TERMII_SENDER_ID?.trim();

	if (!apiKey || !senderId) {
		if (process.env.NODE_ENV === "production") {
			throw new Error("SMS is not configured (TERMII_API_KEY / TERMII_SENDER_ID)");
		}
		console.info(`[sms:dev] Termii is not configured; message for ${maskPhone(to)}: ${text}`);
		return;
	}

	const baseUrl = (process.env.TERMII_BASE_URL?.trim() || "https://api.ng.termii.com").replace(/\/+$/, "");
	const response = await fetch(`${baseUrl}/api/sms/send`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			to: to.replace(/^\+/, ""),
			from: senderId,
			sms: text,
			type: "plain",
			// The DND channel reaches numbers on Do-Not-Disturb; transactional codes need it in Nigeria.
			channel: "dnd",
			api_key: apiKey,
		}),
		signal: AbortSignal.timeout(10_000),
	});

	const body = (await response.json().catch(() => null)) as { code?: string } | null;
	if (!response.ok || (body?.code && body.code !== "ok")) {
		throw new Error(`Termii did not accept the message for ${maskPhone(to)} (HTTP ${response.status})`);
	}
};
