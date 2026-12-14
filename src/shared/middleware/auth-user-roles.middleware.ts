import { Request, Response, NextFunction } from 'express';
import { Role } from '../enums/user-role.enum';
import { ForbiddenError } from '../errors/forbidden.error';

export const authorizeRoles = (allowedRoles: Role[]) => {
    return async (req: Request, res: Response, next: NextFunction) => {
        try {

            // Check if user exists on request
            if (!req.user) {
                throw new ForbiddenError('User not authenticated');
            }

            // Get the user role from the authenticated request
            const userRole = req.user.role;

            if (!userRole) {
                throw new ForbiddenError('No role specified');
            }


            // Check if the user's role is included in the allowed roles
            const isAllowed = allowedRoles.includes(userRole);

            if (!isAllowed) {
                throw new ForbiddenError('You do not have permission to access this resource');
            }

            next();
        } catch (error) {
            next(error);
        }
    };
};