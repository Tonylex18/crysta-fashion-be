import { NextFunction, Request, Response } from "express";
import { authenticate } from "./authenticate";
import { Role } from "../enums/user-role.enum";

/**
 * For public routes that show admins more. Sets req.user when a valid Bearer token is sent;
 * with no token, or a bad or expired one, the request carries on as anonymous instead of failing.
 */
export const optionalAuthenticate = (req: Request, res: Response, next: NextFunction) => {
	if (!req.headers.authorization) {
		return next();
	}
	void authenticate(req, res, (error?: unknown) => {
		if (error) {
			req.user = undefined;
		}
		next();
	});
};

export const isAdminRequest = (req: Request) => req.user?.role === Role.ADMIN;
