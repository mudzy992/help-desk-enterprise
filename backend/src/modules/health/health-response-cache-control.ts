import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isHealthRoutePath } from '../../common/global-http-policy/health-route-ingress';

type HttpMiddlewareRegistry = {
  use(handler: RequestHandler): unknown;
};

/**
 * Apply the health-response cache policy before any response-producing ingress
 * middleware or Nest route. Setting the header up front covers success, probe
 * failures, rate-limit/method errors, thrown exceptions, and unknown health paths.
 */
export function mountHealthResponseCacheControl(
  application: HttpMiddlewareRegistry,
): void {
  application.use((request: Request, response: Response, next: NextFunction) => {
    if (isHealthRoutePath(request.path)) {
      response.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
}
