// Nigerian mobile numbers. Accepts 0803 123 4567, 803..., 234803..., +234 803-123-4567 and
// stores the E.164 form, +2348031234567. Mobile ranges start 70, 80, 81, 90 or 91.
const NIGERIAN_MOBILE = /^(70|80|81|90|91)\d{8}$/;

export const INVALID_PHONE_MESSAGE = "Please enter a valid Nigerian mobile number, e.g. 0803 123 4567.";

/** The number in +234XXXXXXXXXX form, or null if it isn't a Nigerian mobile number. */
export const normalizeNigerianPhone = (input: unknown): string | null => {
	if (typeof input !== "string") return null;
	let digits = input.trim().replace(/[\s\-().]/g, "");
	if (digits.startsWith("+")) digits = digits.slice(1);
	if (!/^\d+$/.test(digits)) return null;
	if (digits.startsWith("234")) digits = digits.slice(3);
	if (digits.startsWith("0")) digits = digits.slice(1);
	return NIGERIAN_MOBILE.test(digits) ? `+234${digits}` : null;
};

/** +234803****567: enough to recognise in logs and messages without exposing the number. */
export const maskPhone = (phone: string) =>
	phone.length > 10 ? `${phone.slice(0, 7)}****${phone.slice(-3)}` : "****";
