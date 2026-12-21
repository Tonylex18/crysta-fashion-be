/**
 * Phone verification by SMS (Termii). Off unless PHONE_VERIFICATION_ENABLED is "true": with it
 * off, no route sends or checks an SMS code, sendSms refuses to send, and the Termii settings
 * aren't needed. The phone number itself stays an optional field on the account.
 *
 * Read on each call (not cached at start-up), so tests can switch it.
 */
export const phoneVerificationEnabled = (): boolean =>
	process.env.PHONE_VERIFICATION_ENABLED?.trim().toLowerCase() === "true";
