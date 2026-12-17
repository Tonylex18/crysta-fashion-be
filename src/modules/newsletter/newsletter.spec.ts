import "dotenv/config";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// Emails are captured instead of sent; failMail makes the next send throw.
const sent: Array<{ to: string; subject: string }> = [];
let failMail = false;
vi.mock("../../utils/sendMail/nodeMailer", () => ({
	default: vi.fn(async (to: string, subject: string) => {
		if (failMail) throw new Error("smtp down");
		sent.push({ to, subject });
	}),
}));

import { app } from "../../app";
import { prisma } from "../../utils/prisma";

const stamp = Date.now();
const emails: string[] = [];
const fresh = (tag: string) => {
	const email = `newsletter-${tag}-${stamp}@example.com`;
	emails.push(email);
	return email;
};
const subscribe = (email: unknown) => request(app).post("/api/newsletter/subscribe").send({ email });

afterEach(() => {
	sent.length = 0;
	failMail = false;
	vi.restoreAllMocks();
});

afterAll(async () => {
	await prisma.newsletterSubscription.deleteMany({ where: { email: { in: emails } } });
	await prisma.$disconnect();
});

describe("POST /api/newsletter/subscribe", () => {
	it("subscribes, sends one welcome email and returns nothing about the record", async () => {
		const email = fresh("new");
		const res = await subscribe(`  ${email.toUpperCase()} `);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, message: "Subscribed successfully" });
		const row = await prisma.newsletterSubscription.findUnique({ where: { email } });
		expect(row?.isActive).toBe(true);
		expect(sent.filter((m) => m.to === email)).toHaveLength(1);
	});

	it("gives the same answer for an address already on the list, without a second email", async () => {
		const email = fresh("again");
		await subscribe(email);
		sent.length = 0;
		const res = await subscribe(email);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, message: "Subscribed successfully" });
		expect(sent).toHaveLength(0);
	});

	it("rejects an invalid address", async () => {
		const res = await subscribe("not-an-email");
		expect(res.status).toBe(400);
		expect(await prisma.newsletterSubscription.findUnique({ where: { email: "not-an-email" } })).toBeNull();
	});

	it("still subscribes when the welcome email fails", async () => {
		const email = fresh("mailfail");
		failMail = true;
		const res = await subscribe(email);
		expect(res.status).toBe(200);
		expect((await prisma.newsletterSubscription.findUnique({ where: { email } }))?.isActive).toBe(true);
	});

	it("answers a server failure with a generic message", async () => {
		vi.spyOn(prisma.newsletterSubscription, "upsert").mockRejectedValueOnce(new Error("relation \"secret_table\" does not exist"));
		const res = await subscribe(fresh("dberror"));
		expect(res.status).toBe(500);
		expect(res.body.message).toBe("We couldn't subscribe you right now. Please try again.");
		expect(JSON.stringify(res.body)).not.toContain("secret_table");
	});
});
