import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env';

export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction) {
  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Allow embedding inside AI Studio preview iframe unless strict frame protection is enabled
  if (process.env.STRICT_FRAME_OPTIONS === 'true') {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }

  // Cross-site scripting filter
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Preserve same-origin default: only emit CORS headers when explicitly configured (and never wildcard on auth)
  const origin = req.headers.origin;
  if (config.corsOrigin && config.corsOrigin !== '*') {
    const allowedOrigins = config.corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
    }
  }

  // Handle pre-flight OPTIONS request
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  next();
}
