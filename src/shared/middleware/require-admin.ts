import { Request, Response, NextFunction } from "express";
import { Role } from "../enums/user-role.enum";

export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role !== Role.ADMIN) {
    return res.status(403).json({ message: "Forbidden" });
  }
  next();
};
