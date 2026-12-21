import { afterEach, describe, expect, it, vi } from "vitest";
import { sendSms } from "./termii";

const ENV_KEYS = ["NODE_ENV", "TERMII_API_KEY", "TERMII_SENDER_ID", "TERMII_BASE_URL", "PHONE_VERIFICATION_ENABLED"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const setEnv = (values: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
	for (const key of ENV_KEYS) {
		if (key === "NODE_ENV") continue;
		delete process.env[key];
	}
	// SMS is only sent while phone verification is switched on.
	Object.assign(process.env, { PHONE_VERIFICATION_ENABLED: "true" }, values);
};

const API_KEY = "termii-test-key-not-real";

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("sendSms (Termii)", () => {
	it("sends nothing while phone verification is switched off, even with Termii configured", async () => {
		setEnv({ TERMII_API_KEY: API_KEY, TERMII_SENDER_ID: "enewa", PHONE_VERIFICATION_ENABLED: "false" });
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
		await expect(sendSms("+2348031234567", "Your code is 123456")).rejects.toThrow(/switched off/);
		delete process.env.PHONE_VERIFICATION_ENABLED;
		await expect(sendSms("+2348031234567", "Your code is 123456")).rejects.toThrow(/switched off/);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});

	it("posts a plain DND message to Termii without the + in the number", async () => {
		setEnv({ TERMII_API_KEY: API_KEY, TERMII_SENDER_ID: "Crysta" });
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: "ok", message_id: "1" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await sendSms("+2348031234567", "Your code is 123456");

		expect(fetchMock).toHaveBeenCalledOnce();
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.ng.termii.com/api/sms/send");
		expect(JSON.parse(String(init.body))).toEqual({
			to: "2348031234567",
			from: "Crysta",
			sms: "Your code is 123456",
			type: "plain",
			channel: "dnd",
			api_key: API_KEY,
		});
	});

	it("uses the account's base URL when set", async () => {
		setEnv({ TERMII_API_KEY: API_KEY, TERMII_SENDER_ID: "Crysta", TERMII_BASE_URL: "https://v3.api.termii.com/" });
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: "ok" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		await sendSms("+2348031234567", "hi");
		expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe("https://v3.api.termii.com/api/sms/send");
	});

	it("throws when Termii refuses the message, without the key, number or text in the error", async () => {
		setEnv({ TERMII_API_KEY: API_KEY, TERMII_SENDER_ID: "Crysta" });
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Insufficient balance" }), { status: 400 })));
		const error = await sendSms("+2348031234567", "Your code is 123456").catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain(API_KEY);
		expect((error as Error).message).not.toContain("123456");
		expect((error as Error).message).not.toContain("8031234567");

		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "error" }), { status: 200 })));
		await expect(sendSms("+2348031234567", "hi")).rejects.toThrow();
	});

	it("prints the message instead of sending when Termii isn't configured outside production", async () => {
		setEnv({ NODE_ENV: "development" });
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

		await sendSms("+2348031234567", "Your code is 123456");

		expect(fetchMock).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledOnce();
		expect(String(log.mock.calls[0][0])).toContain("123456");
		expect(String(log.mock.calls[0][0])).not.toContain("+2348031234567");
	});

	it("refuses to fall back to the console in production", async () => {
		setEnv({ NODE_ENV: "production" });
		vi.stubGlobal("fetch", vi.fn());
		await expect(sendSms("+2348031234567", "Your code is 123456")).rejects.toThrow(/not configured/);
	});
});
