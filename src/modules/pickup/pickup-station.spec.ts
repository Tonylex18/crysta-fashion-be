import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../app";
import { prisma } from "../../utils/prisma";
import { hashPassword } from "../../utils/password.util";
import { adminSignIn, confirmPassword, expirePasswordCheck } from "../../test-utils/admin-session";

// Fixture states (with a stamp) so real shipping rates and stations are never touched.
const stamp = Date.now();
const PASSWORD = "Pickup-station-pass-123!";
const STATE = `ZZPICKUP${stamp}`;
const OFF_STATE = `ZZPICKUPOFF${stamp}`;
const userIds: string[] = [];
let adminToken = "";
let customerToken = "";

const station = (overrides: Record<string, unknown> = {}) => ({
	name: `Jibowu Park ${stamp}`,
	address: "Jibowu Motor Park, Ikorodu Road, Yaba",
	state: STATE.toLowerCase(),
	city: "Yaba",
	latitude: 6.5244,
	longitude: 3.3792,
	googlePlaceId: `test_place_${stamp}`,
	logisticsName: "GIG Logistics",
	logisticsPhone: "0803 123 4567",
	...overrides,
});

const post = (body: unknown, token = adminToken) => request(app).post("/api/admin/pickup-stations").set("Authorization", `Bearer ${token}`).send(body as object);
const patch = (id: string, body: unknown, token = adminToken) =>
	request(app).patch(`/api/admin/pickup-stations/${id}`).set("Authorization", `Bearer ${token}`).send(body as object);
const list = (query: Record<string, string> = {}) => request(app).get("/api/admin/pickup-stations").query(query).set("Authorization", `Bearer ${adminToken}`);

beforeAll(async () => {
	await prisma.shippingRate.create({ data: { state: STATE, baseFeeKobo: 250_000 } });
	await prisma.shippingRate.create({ data: { state: OFF_STATE, baseFeeKobo: 250_000, isActive: false } });
	const hash = hashPassword(PASSWORD);
	const admin = await prisma.user.create({ data: { email: `pickup-admin-${stamp}@example.com`, password: hash, passwordHash: hash, role: "ADMIN", isEmailVerified: true } });
	const customer = await prisma.user.create({ data: { email: `pickup-customer-${stamp}@example.com`, password: hash, passwordHash: hash, isEmailVerified: true } });
	userIds.push(admin.id, customer.id);
	const login = await adminSignIn(app, admin.email, PASSWORD);
	expect(login.status).toBe(200);
	adminToken = login.body.accessToken;
	customerToken = (await request(app).post("/api/user/login").send({ email: customer.email, password: PASSWORD })).body.accessToken;
});

afterAll(async () => {
	// Also by the run stamp: a station saved under another state (e.g. while a check is broken)
	// must not outlive the run.
	await prisma.pickupStation.deleteMany({ where: { OR: [{ state: { in: [STATE, OFF_STATE] } }, { name: { contains: String(stamp) } }] } });
	await prisma.shippingRate.deleteMany({ where: { state: { in: [STATE, OFF_STATE] } } });
	await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.adminRecoveryCode.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.newsletterSubscription.deleteMany({ where: { userId: { in: userIds } } });
	await prisma.user.deleteMany({ where: { id: { in: userIds } } });
	await prisma.$disconnect();
});

describe("admin pickup stations", () => {
	let id = "";

	it("adds a station, storing the state as shipping rates do and the phone in +234 form", async () => {
		const res = await post(station());
		expect(res.status).toBe(201);
		expect(res.body.data).toMatchObject({ state: STATE, logisticsPhone: "+2348031234567", isActive: true, googlePlaceId: `test_place_${stamp}` });
		id = res.body.data.id;
	});

	it("needs a state with an active delivery fee", async () => {
		const none = await post(station({ state: `ZZNOFEE${stamp}`, googlePlaceId: null }));
		expect(none.status).toBe(400);
		expect(none.body.fields.state).toMatch(/shipping rates page/);
		const off = await post(station({ state: OFF_STATE, googlePlaceId: null }));
		expect(off.status).toBe(400);
		expect(off.body.fields.state).toBeTruthy();
	});

	it("checks every field and refuses unknown ones", async () => {
		const res = await post(station({ name: "  ", latitude: 51.5, longitude: "3.3", logisticsPhone: "12345", googlePlaceId: "bad place!", isActive: false }));
		expect(res.status).toBe(400);
		expect(res.body.message).toBe("Please check the highlighted fields.");
		expect(Object.keys(res.body.fields).sort()).toEqual(expect.arrayContaining(["name", "latitude", "longitude", "logisticsPhone", "googlePlaceId"]));
		expect(JSON.stringify(res.body)).not.toMatch(/zod|stack|prisma/i);
		const extra = await post({ ...station({ googlePlaceId: null }), isActive: false });
		expect(extra.status).toBe(400);
	});

	it("refuses the same Google place twice", async () => {
		const res = await post(station({ name: "Another name" }));
		expect(res.status).toBe(409);
		expect(res.body.fields.googlePlaceId).toMatch(/already a pickup station/);
	});

	it("edits a station and deactivates it without deleting it", async () => {
		const edited = await patch(id, { name: `Jibowu Terminal ${stamp}`, logisticsPhone: "+234 909 000 1111" });
		expect(edited.status).toBe(200);
		expect(edited.body.data).toMatchObject({ name: `Jibowu Terminal ${stamp}`, logisticsPhone: "+2349090001111" });

		const off = await patch(id, { isActive: false });
		expect(off.status).toBe(200);
		expect(off.body.data.isActive).toBe(false);
		expect(await prisma.pickupStation.count({ where: { id } })).toBe(1);

		const inactive = await list({ state: STATE.toLowerCase(), active: "false" });
		expect(inactive.body.data.map((s: { id: string }) => s.id)).toContain(id);
		const active = await list({ state: STATE, active: "true" });
		expect(active.body.data.map((s: { id: string }) => s.id)).not.toContain(id);

		expect((await patch(id, { state: `ZZNOFEE${stamp}` })).status).toBe(400);
		expect((await patch(id, {})).status).toBe(400);
	});

	it("answers 404 for an unknown station and has no delete", async () => {
		expect((await patch("00000000-0000-4000-8000-000000000000", { name: "x" })).status).toBe(404);
		expect((await patch("not-an-id", { name: "x" })).status).toBe(404);
		const del = await request(app).delete(`/api/admin/pickup-stations/${id}`).set("Authorization", `Bearer ${adminToken}`);
		expect(del.status).toBe(404);
		expect(await prisma.pickupStation.count({ where: { id } })).toBe(1);
	});

	it("is for admins only, and changes need a recent password check", async () => {
		expect((await request(app).get("/api/admin/pickup-stations")).status).toBe(401);
		expect((await post(station({ googlePlaceId: null }), customerToken)).status).toBe(403);
		expect((await patch(id, { isActive: true }, customerToken)).status).toBe(403);

		await expirePasswordCheck(adminToken);
		expect((await list()).status).toBe(200); // reading the list doesn't need it
		const stalePost = await post(station({ googlePlaceId: null, name: "Stale" }));
		expect(stalePost.status).toBe(403);
		expect(stalePost.body.code).toBe("REAUTH_REQUIRED");
		const stalePatch = await patch(id, { isActive: true });
		expect(stalePatch.status).toBe(403);
		expect(stalePatch.body.code).toBe("REAUTH_REQUIRED");

		expect((await confirmPassword(app, adminToken, PASSWORD)).status).toBe(200);
		expect((await patch(id, { isActive: true })).status).toBe(200);
	});
});
