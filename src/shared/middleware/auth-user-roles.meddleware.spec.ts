import { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { Role } from "../enums/user-role.enum";
import { ForbiddenError } from "../errors/forbidden.error";
import { authorizeRoles } from "./auth-user-roles.middleware";

// The middleware never throws: it passes a ForbiddenError to next() instead.
const run = async (user: unknown, allowed: Role[] = [Role.ADMIN]) => {
	const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
	await authorizeRoles(allowed)({ user } as Request, {} as Response, next);
	expect(next).toHaveBeenCalledOnce();
	return next.mock.calls[0][0];
};

describe("authorizeRoles()", () => {
	it("rejects a request with no authenticated user", async () => {
		const error = await run(undefined);
		expect(error).toBeInstanceOf(ForbiddenError);
		expect(error.statusCode).toBe(403);
	});

	it("rejects a user with no role", async () => {
		expect(await run({ id: "u1" })).toBeInstanceOf(ForbiddenError);
	});

	it("rejects a role that isn't allowed", async () => {
		expect(await run({ id: "u1", role: Role.USER })).toBeInstanceOf(ForbiddenError);
	});

	it("is case-sensitive: a lowercase role is not the ADMIN role", async () => {
		expect(await run({ id: "u1", role: "admin" })).toBeInstanceOf(ForbiddenError);
	});

	it("calls next() with no error for an allowed role", async () => {
		expect(await run({ id: "u1", role: Role.ADMIN })).toBeUndefined();
		expect(await run({ id: "u1", role: Role.USER }, [Role.USER, Role.ADMIN])).toBeUndefined();
	});
});
