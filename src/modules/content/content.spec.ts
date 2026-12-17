import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import crypto from "crypto";

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { signAccessToken } from "../../utils/auth-session";
import { ENV } from "../../config/env";
import { sanitizeRichText } from "./sanitize";

// Uses its own admin, customer, FAQ items and page. The site settings and the homepage section
// it touches are restored afterwards; every other content row is left alone.

const stamp = Date.now();
const PASSWORD = "Content-password-123!";
const adminEmail = `content-admin-${stamp}@example.com`;
const customerEmail = `content-customer-${stamp}@example.com`;
const userIds: string[] = [];
const faqIds: string[] = [];
const pageSlug = `test-page-${stamp}`;
const fakeImage = `https://res.cloudinary.com/${ENV.CLOUDINARY_CLOUD_NAME || "test-cloud"}/image/upload/v1/crysta/content/${crypto.randomUUID()}.jpg`;

let adminToken = "";
let reauthToken = "";
let adminId = "";
let customerToken = "";

const TOUCHED_SETTINGS = ["announcement", "store", "contact"];
let savedSettings: Awaited<ReturnType<typeof prisma.siteSetting.findMany>> = [];
let savedSection: Awaited<ReturnType<typeof prisma.homeSection.findUnique>> = null;

beforeAll(async () => {
	const hash = hashPassword(PASSWORD);
	const admin = await prisma.user.create({
		data: { email: adminEmail, name: "Content Admin", password: hash, passwordHash: hash, isEmailVerified: true, role: "ADMIN" },
	});
	const customer = await prisma.user.create({
		data: { email: customerEmail, name: "Content Customer", password: hash, passwordHash: hash, isEmailVerified: true },
	});
	userIds.push(admin.id, customer.id);
	adminId = admin.id;
	customerToken = signAccessToken({ id: customer.id, email: customer.email, role: "USER" as any }, crypto.randomUUID());

	const login = await request(app).post("/api/admin/admin-login").send({ email: adminEmail, password: PASSWORD });
	adminToken = login.body.accessToken;
	reauthToken = login.body.reauthToken;

	savedSettings = await prisma.siteSetting.findMany({ where: { key: { in: TOUCHED_SETTINGS } } });
	savedSection = await prisma.homeSection.findUnique({ where: { type: "BANNER" } });
	await prisma.storedImage.create({ data: { url: fakeImage, publicId: `test/${stamp}`, sha256: "test" } });
});

afterAll(async () => {
	await prisma.faqItem.deleteMany({ where: { id: { in: faqIds } } });
	await prisma.contentPage.deleteMany({ where: { slug: pageSlug } });
	await prisma.contentAuditLog.deleteMany({ where: { actorId: adminId } });
	await prisma.siteSetting.deleteMany({ where: { key: { in: TOUCHED_SETTINGS } } });
	for (const row of savedSettings) await prisma.siteSetting.create({ data: row as any });
	if (savedSection) {
		const { id, createdAt: _c, updatedAt: _u, ...rest } = savedSection;
		await prisma.homeSection.update({ where: { id }, data: rest as any });
	} else {
		await prisma.homeSection.deleteMany({ where: { type: "BANNER" } });
	}
	await prisma.storedImage.deleteMany({ where: { url: fakeImage } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

const asAdmin = (req: request.Test) => req.set("Authorization", `Bearer ${adminToken}`);

const createFaq = async (question: string, answer: string) => {
	const res = await asAdmin(request(app).post("/api/admin/content/faqs")).send({ question, answer });
	if (res.body?.data?.id) faqIds.push(res.body.data.id);
	return res;
};

const publicFaqs = (previewToken?: string) => {
	const req = request(app).get("/api/content/faqs");
	return previewToken ? req.set("X-Content-Preview", previewToken) : req;
};

describe("content manager: who can change content", () => {
	it("rejects anonymous callers and customers, and lets admins in", async () => {
		expect((await request(app).get("/api/admin/content/faqs")).status).toBe(401);
		const asCustomer = await request(app).get("/api/admin/content/faqs").set("Authorization", `Bearer ${customerToken}`);
		expect(asCustomer.status).toBe(403);
		const asCustomerWrite = await request(app)
			.post("/api/admin/content/faqs")
			.set("Authorization", `Bearer ${customerToken}`)
			.send({ question: "Hijack?", answer: "<p>No</p>" });
		expect(asCustomerWrite.status).toBe(403);
		expect((await asAdmin(request(app).get("/api/admin/content/faqs"))).status).toBe(200);
	});

	it("needs a password confirmation (re-auth grant) to delete", async () => {
		const created = await createFaq(`Delete me ${stamp}?`, "<p>Soon gone.</p>");
		const id = created.body.data.id;

		const withoutGrant = await asAdmin(request(app).delete(`/api/admin/content/faqs/${id}`));
		expect(withoutGrant.status).toBe(403);
		expect(withoutGrant.body.code).toBe("REAUTH_REQUIRED");

		const withGrant = await asAdmin(request(app).delete(`/api/admin/content/faqs/${id}`)).set("X-Reauth-Token", reauthToken);
		expect(withGrant.status).toBe(200);
		expect(await prisma.faqItem.findUnique({ where: { id } })).toBeNull();
	});

	it("records who changed what in the audit log", async () => {
		const created = await createFaq(`Audited ${stamp}?`, "<p>First answer.</p>");
		const id = created.body.data.id;
		await asAdmin(request(app).put(`/api/admin/content/faqs/${id}`)).send({ question: `Audited ${stamp}?`, answer: "<p>Second answer.</p>" });

		const rows = await prisma.contentAuditLog.findMany({ where: { entityType: "FaqItem", entityId: id }, orderBy: { createdAt: "asc" } });
		expect(rows.map((row) => row.action)).toEqual(["CREATE", "SAVE_DRAFT"]);
		expect(rows.every((row) => row.actorId === adminId && row.actorEmail === adminEmail)).toBe(true);
		expect(rows[1].details).toEqual({ changes: { answer: { before: "<p>First answer.</p>", after: "<p>Second answer.</p>" } } });
	});
});

describe("content manager: sanitising and validation", () => {
	it("strips scripts, event handlers, unsafe links and outside images from rich text", () => {
		const dirty = [
			'<p onclick="steal()">Hello <strong>there</strong><script>alert(1)</script></p>',
			'<a href="javascript:alert(1)">bad</a>',
			'<a href="https://example.com" target="_blank">ok</a>',
			'<img src="https://evil.example/x.png" onerror="alert(1)">',
			`<img src="${fakeImage}" alt="ours">`,
			'<iframe src="https://evil.example"></iframe><style>p{}</style>',
			'<p style="color:red">styled</p>',
		].join("");
		const clean = sanitizeRichText(dirty);

		expect(clean).not.toMatch(/script|onclick|onerror|javascript:|iframe|<style|style=|evil\.example/i);
		expect(clean).toContain("<strong>there</strong>");
		expect(clean).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer nofollow">ok</a>');
		expect(clean).toContain(`<img src="${fakeImage}" alt="ours" />`);
		expect(clean).toContain("<p>styled</p>");
	});

	it("stores the sanitised version, not what was sent", async () => {
		const res = await createFaq(`Sanitised ${stamp}?`, '<p>Safe<script>alert("x")</script><img src=x onerror=alert(1)></p>');
		expect(res.status).toBe(201);
		const stored = await prisma.faqItem.findUnique({ where: { id: res.body.data.id } });
		expect(stored!.answer).toBe("<p>Safe</p>");
	});

	it("rejects over-long text, control characters, and a rich-text field that is empty once cleaned", async () => {
		expect((await createFaq("x".repeat(201), "<p>ok</p>")).status).toBe(400);
		expect((await createFaq("Bad\u0007char?", "<p>ok</p>")).status).toBe(400);
		const emptied = await createFaq(`Empty ${stamp}?`, "<script>only a script</script>");
		expect(emptied.status).toBe(400);
		expect(emptied.body.fields.answer).toBe("Required");
	});

	it("rejects unsafe links, outside images and images not uploaded through us, and normalises phone numbers", async () => {
		const save = (value: unknown) => asAdmin(request(app).put("/api/admin/content/settings/announcement")).send({ value });
		const base = { enabled: true, text: "Free delivery in Lagos this week", linkLabel: "Shop", linkUrl: "/products" };

		expect((await save(base)).status).toBe(200);
		for (const linkUrl of ["javascript:alert(1)", "//evil.example", "http://insecure.example", "data:text/html,hi"]) {
			expect((await save({ ...base, linkUrl })).status).toBe(400);
		}
		expect((await save({ ...base, text: "x".repeat(161) })).status).toBe(400);
		expect((await asAdmin(request(app).put("/api/admin/content/settings/not-a-key")).send({ value: {} })).status).toBe(404);

		const store = (logoUrl: string) =>
			asAdmin(request(app).put("/api/admin/content/settings/store")).send({ value: { name: "Crysta", tagline: "", logoUrl, faviconUrl: "" } });
		expect((await store("https://evil.example/logo.png")).status).toBe(400);
		const unknownCloudinary = fakeImage.replace(/[^/]+\.jpg$/, "not-uploaded.jpg");
		expect((await store(unknownCloudinary)).status).toBe(400);

		const contact = await asAdmin(request(app).put("/api/admin/content/settings/contact")).send({
			value: { email: "", phone: "", whatsapp: "0803 123 4567", address: "", hours: "" },
		});
		expect(contact.status).toBe(200);
		expect(contact.body.data.draft.whatsapp).toBe("+2348031234567");
	});
});

describe("content manager: drafts, publishing and preview", () => {
	it("shows only published copies publicly; edits stay draft until published again", async () => {
		const created = await createFaq(`Visible ${stamp}?`, "<p>Version one.</p>");
		const id = created.body.data.id;
		const find = async (previewToken?: string) => (await publicFaqs(previewToken)).body.data.find((item: any) => item.id === id);

		expect(await find()).toBeUndefined();

		expect((await asAdmin(request(app).post(`/api/admin/content/faqs/${id}/publish`))).status).toBe(200);
		expect((await find())?.answer).toBe("<p>Version one.</p>");

		await asAdmin(request(app).put(`/api/admin/content/faqs/${id}`)).send({ question: `Visible ${stamp}?`, answer: "<p>Version two.</p>" });
		expect((await find())?.answer).toBe("<p>Version one.</p>");

		await asAdmin(request(app).post(`/api/admin/content/faqs/${id}/publish`));
		expect((await find())?.answer).toBe("<p>Version two.</p>");

		await asAdmin(request(app).post(`/api/admin/content/faqs/${id}/unpublish`));
		expect(await find()).toBeUndefined();
	});

	it("serves public responses with a short cache, and drafts only with a valid preview token", async () => {
		const created = await createFaq(`Preview ${stamp}?`, "<p>Draft only.</p>");
		const id = created.body.data.id;

		const anonymous = await publicFaqs();
		expect(anonymous.headers["cache-control"]).toBe("public, max-age=60");
		expect(anonymous.body.data.some((item: any) => item.id === id)).toBe(false);

		const token = (await asAdmin(request(app).post("/api/admin/content/preview-token"))).body.data.token;
		const preview = await publicFaqs(token);
		expect(preview.headers["cache-control"]).toBe("private, no-store");
		expect(preview.body.preview).toBe(true);
		expect(preview.body.data.find((item: any) => item.id === id)?.answer).toBe("<p>Draft only.</p>");

		// A made-up token, or a token from a customer, shows published content only.
		const forged = await publicFaqs(`${token.slice(0, -4)}AAAA`);
		expect(forged.body.preview).toBe(false);
		expect(forged.body.data.some((item: any) => item.id === id)).toBe(false);
		expect((await request(app).post("/api/admin/content/preview-token").set("Authorization", `Bearer ${customerToken}`)).status).toBe(403);
	});

	it("stops honouring a preview token once its admin session is signed out", async () => {
		const login = await request(app).post("/api/admin/admin-login").send({ email: adminEmail, password: PASSWORD });
		const token = (
			await request(app).post("/api/admin/content/preview-token").set("Authorization", `Bearer ${login.body.accessToken}`)
		).body.data.token;
		const created = await createFaq(`Signed out ${stamp}?`, "<p>Hidden draft.</p>");
		const id = created.body.data.id;

		expect((await publicFaqs(token)).body.preview).toBe(true);
		await prisma.refreshToken.updateMany({ where: { userId: adminId, revokedAt: null }, data: { revokedAt: new Date() } });
		const after = await publicFaqs(token);
		expect(after.body.preview).toBe(false);
		expect(after.body.data.some((item: any) => item.id === id)).toBe(false);

		// Later tests need a live session again.
		const again = await request(app).post("/api/admin/admin-login").send({ email: adminEmail, password: PASSWORD });
		adminToken = again.body.accessToken;
		reauthToken = again.body.reauthToken;
	});

	it("returns 404 for a page until it is published, and again after unpublishing", async () => {
		const created = await asAdmin(request(app).post("/api/admin/content/pages")).send({
			slug: pageSlug,
			title: "Test policy",
			body: "<h2>Section</h2><p>Body text.</p>",
		});
		expect(created.status).toBe(201);
		const id = created.body.data.id;

		expect((await request(app).get(`/api/content/pages/${pageSlug}`)).status).toBe(404);
		await asAdmin(request(app).post(`/api/admin/content/pages/${id}/publish`));
		const published = await request(app).get(`/api/content/pages/${pageSlug}`);
		expect(published.status).toBe(200);
		expect(published.body.data).toMatchObject({ title: "Test policy", body: "<h2>Section</h2><p>Body text.</p>" });

		const duplicate = await asAdmin(request(app).post("/api/admin/content/pages")).send({ slug: pageSlug, title: "Again", body: "" });
		expect(duplicate.status).toBe(409);

		await asAdmin(request(app).post(`/api/admin/content/pages/${id}/unpublish`));
		expect((await request(app).get(`/api/content/pages/${pageSlug}`)).status).toBe(404);
		expect((await request(app).get("/api/content/pages/..%2Fetc")).status).toBe(404);
	});

	it("leaves hidden or unpublished homepage sections out, and validates section content by type", async () => {
		const bannerConfig = { eyebrow: "New", heading: `Banner ${stamp}`, highlight: "", ctaLabel: "Shop", ctaLink: "/products", imageUrl: fakeImage };
		const section =
			savedSection ??
			(await prisma.homeSection.create({ data: { type: "BANNER", order: 99, config: bannerConfig, status: "DRAFT" } }));

		const bad = await asAdmin(request(app).put(`/api/admin/content/home-sections/${section.id}`)).send({
			config: { ...bannerConfig, heading: "" },
		});
		expect(bad.status).toBe(400);

		await asAdmin(request(app).put(`/api/admin/content/home-sections/${section.id}`)).send({ config: bannerConfig });
		await asAdmin(request(app).post(`/api/admin/content/home-sections/${section.id}/publish`));
		const banner = async () => (await request(app).get("/api/content/home-sections")).body.data.find((s: any) => s.type === "BANNER");
		expect((await banner())?.config.heading).toBe(`Banner ${stamp}`);

		await asAdmin(request(app).patch(`/api/admin/content/home-sections/${section.id}/visibility`)).send({ visible: false });
		expect(await banner()).toBeUndefined();
	});
});
