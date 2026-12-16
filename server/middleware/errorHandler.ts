import { Request, Response, NextFunction } from 'express';
import { logger } from '../observability/logger';
import { metrics } from '../observability/metrics';

export interface AppError extends Error {
  code?: string;
  statusCode?: number;
  component?: string;
  details?: any;
}

export function errorHandler(err: AppError, req: Request, res: Response, _next: NextFunction) {
  const requestId = req.id || 'untracked_req';
  const statusCode =
    err.statusCode ||
    (err.code === 'AUTH_ERROR'
      ? 401
      : err.code === 'FORBIDDEN'
      ? 403
      : err.code === 'NOT_FOUND'
      ? 404
      : err.code === 'CONFLICT'
      ? 409
      : err.code === 'VALIDATION_ERROR' || (err as any).type === 'entity.parse.failed'
      ? 400
      : (err as any).type === 'entity.too.large'
      ? 413
      : 500);

  let errorCode = err.code || 'INTERNAL_ERROR';
  if ((err as any).type === 'entity.parse.failed') {
    errorCode = 'VALIDATION_ERROR';
  } else if ((err as any).type === 'entity.too.large') {
    errorCode = 'PAYLOAD_TOO_LARGE';
  } else if (err.message?.toLowerCase().includes('timeout')) {
    errorCode = 'EXECUTION_TIMEOUT';
  } else if (err.message?.toLowerCase().includes('gemini')) {
    errorCode = 'AI_ERROR';
  }

  const component = err.component || 'BACKEND_SERVER';

  let safeMessage = err.message || 'An unexpected internal error occurred.';
  if (
    safeMessage.includes('/home') ||
    safeMessage.includes('/usr') ||
    safeMessage.includes('/app/') ||
    safeMessage.includes('node_modules') ||
    safeMessage.toLowerCase().includes('api_key') ||
    safeMessage.toLowerCase().includes('jwt_secret')
  ) {
    safeMessage = 'An internal system error occurred while processing the request.';
  }

  metrics.recordError(requestId, errorCode, component, safeMessage);
  logger.error(
    'unhandled_request_error',
    requestId,
    errorCode,
    safeMessage,
    component,
    req.startTime ? Date.now() - req.startTime : undefined
  );

  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }

  return res.status(statusCode).json({
    success: false,
    error: {
      code: errorCode,
      message: safeMessage,
      requestId,
    },
  });
}
