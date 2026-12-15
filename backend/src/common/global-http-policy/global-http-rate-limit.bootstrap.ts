import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { GlobalHttpRateLimitMiddleware } from './global-http-rate-limit.middleware';

type HttpMiddlewareRegistry = {
  use(handler: RequestHandler): unknown;
};

/**
 * Mount the limiter before body parsers. CORS is installed earlier with
 * `preflightContinue: true`; after its headers are applied, every request (also
 * OPTIONS preflights) consumes the same global IP budget before parsing/routes.
 */
export function mountGlobalHttpRateLimitIngress(
  application: HttpMiddlewareRegistry,
  middleware: GlobalHttpRateLimitMiddleware,
): void {
  application.use((request: Request, response: Response, next: NextFunction) => {
    middleware.use(request, response, next);
  });
  application.use((request: Request, response: Response, next: NextFunction) => {
    if (
      request.method.toUpperCase() === 'OPTIONS' &&
      typeof request.headers['access-control-request-method'] === 'string'
    ) {
      response.status(204).end();
      return;
    }
    next();
  });
}
