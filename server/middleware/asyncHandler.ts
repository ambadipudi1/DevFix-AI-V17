import { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Wraps an async Express 4 route handler so rejected promises are
 * deterministically forwarded to the centralized JSON errorHandler.
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any> | any
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
