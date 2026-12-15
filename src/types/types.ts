import { Role } from "../shared/enums/user-role.enum";


declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        role: Role;
        email: string;
        sid?: string;
      };
      rawBody?: Buffer;
    }
  }
}

export {};

