import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { Role } from '../shared/enums/user-role.enum';
import { prisma } from '../utils/prisma';


export const authenticateToken = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ 
        message: 'Please sign in to access this resource',
        success: false,
        status: 401
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET as string) as any;
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, email: true, role: true }
    });
    
    if (!user) {
      return res.status(401).json({ 
        message: 'Invalid authentication token. Please sign in again',
        success: false,
        status: 401
      });
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: ((decoded as any).role as Role) || Role.USER,
    } as any;
    return next();
  } catch (error) {
    console.error('Auth middleware error:', error);
    return res.status(401).json({ 
      message: 'Invalid or expired token. Please sign in again',
      success: false,
      status: 401
    });
  }
};
