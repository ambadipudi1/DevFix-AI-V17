import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { db, UserRecord } from '../database/db';
import { logger } from '../observability/logger';

export interface TokenPayload {
  userId: string;
  email: string;
  role: 'developer' | 'admin';
}

export function generateToken(user: Pick<UserRecord, 'id' | 'email' | 'role'>): string {
  const payload: TokenPayload = {
    userId: user.id,
    email: user.email,
    role: user.role,
  };
  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    return jwt.verify(token, config.jwtSecret) as TokenPayload;
  } catch {
    return null;
  }
}

function attachAuthenticatedUser(req: Request, payload: TokenPayload): boolean {
  const user = db.findUserById(payload.userId);
  if (!user) return false;
  if (config.nodeEnv === 'production' && db.isDemoUser(user)) {
    return false;
  }
  req.userId = user.id;
  req.userRole = user.role;
  req.userEmail = user.email;
  return true;
}

/**
 * Enforces valid authentication token in Authorization: Bearer <token>
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;

  if (!token) {
    logger.warn('auth_unauthorized', req.id || 'no_req', 'Missing Bearer token in request');
    return res.status(401).json({
      success: false,
      error: {
        code: 'AUTH_ERROR',
        message: 'Authentication required. Please sign in or provide a valid Bearer token.',
      },
    });
  }

  const payload = verifyToken(token);
  if (!payload || !attachAuthenticatedUser(req, payload)) {
    logger.warn('auth_invalid_token', req.id || 'no_req', 'Invalid, expired, or disabled Bearer token');
    return res.status(401).json({
      success: false,
      error: {
        code: 'AUTH_ERROR',
        message: 'Invalid or expired authentication token. Please sign in again.',
      },
    });
  }

  next();
}

/**
 * Enforces administrator privileges after requireAuth.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.userId) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'AUTH_ERROR',
        message: 'Authentication required.',
      },
    });
  }

  if (req.userRole !== 'admin') {
    logger.warn('auth_forbidden_admin', req.id || 'no_req', `User ${req.userId} attempted admin operation`);
    return res.status(403).json({
      success: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Administrator privileges are required for this endpoint.',
      },
    });
  }

  next();
}

/**
 * Extracts userId if present and valid, otherwise permits guest access.
 */
export function optionalAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;

  if (token) {
    const payload = verifyToken(token);
    if (payload) {
      attachAuthenticatedUser(req, payload);
    }
  }
  next();
}
