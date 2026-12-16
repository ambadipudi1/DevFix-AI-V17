import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

// Extend Express Request interface to include id, startTime, userId, userRole, userEmail
declare global {
  namespace Express {
    interface Request {
      id?: string;
      externalCorrelationId?: string;
      startTime?: number;
      userId?: string;
      userRole?: 'developer' | 'admin';
      userEmail?: string;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction) {
  // Always generate an authoritative server-side internal request/execution ID;
  // never trust client-supplied X-Request-Id for internal scoping or activity logs.
  const requestId = `req_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const rawCorrelation = req.headers['x-request-id'];
  if (typeof rawCorrelation === 'string' && rawCorrelation.trim()) {
    req.externalCorrelationId = rawCorrelation.trim().slice(0, 64);
  }

  req.id = requestId;
  req.startTime = Date.now();

  res.setHeader('X-Request-Id', requestId);
  next();
}
