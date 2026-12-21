/**
 * Phone verification by SMS (Termii). Off unless PHONE_VERIFICATION_ENABLED is "true": with it
 * off, no route sends or checks an SMS code, sendSms refuses to send, and the Termii settings
 * aren't needed. The phone number itself stays an optional field on the account.
 *
 * Read on each call (not cached at start-up), so tests can switch it.
 */
export const phoneVerificationEnabled = (): boolean =>
	process.env.PHONE_VERIFICATION_ENABLED?.trim().toLowerCase() === "true";

/**
 * Home delivery to a street address. Off unless HOME_DELIVERY_ENABLED is "true": checkout is
 * pickup-only (a park station), and the address step refuses. The address code is kept so it can
 * be switched back on. Read on each call, so tests can switch it.
 */
export const homeDeliveryEnabled = (): boolean =>
	process.env.HOME_DELIVERY_ENABLED?.trim().toLowerCase() === "true";
