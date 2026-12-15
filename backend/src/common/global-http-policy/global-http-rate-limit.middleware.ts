import { isIP } from 'node:net';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { toStandardErrorResponse } from '../request-context/format-error-response';
import { getRequestId } from '../request-context/request-context.storage';
import { resolveRequestId } from '../request-context/resolve-request-id';
import {
  createGlobalHttpRateLimitUnavailableException,
  GlobalHttpRateLimiter,
} from './global-http-rate-limit';

/**
 * Resolves the address selected by Express' configured trust-proxy chain. This
 * deliberately never parses X-Forwarded-For itself: an untrusted forwarding
 * header must not let a caller mint a fresh bucket. Equivalent IPv6 spellings
 * and IPv4-mapped IPv6 addresses are normalized to one HMAC identity.
 */
export function resolveGlobalHttpRateLimitClientIp(
  request: Pick<Request, 'ip' | 'socket'>,
): string {
  const resolved = normalizeGlobalHttpRateLimitIp(request.ip);
  if (resolved !== null) return resolved;
  return normalizeGlobalHttpRateLimitIp(request.socket.remoteAddress) ?? 'unknown';
}

export function normalizeGlobalHttpRateLimitIp(
  value: string | undefined | null,
): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return null;
  const family = isIP(normalized);
  if (family === 4) return normalized;
  if (family !== 6) return null;

  // WHATWG URL parsing canonicalizes compressed and expanded IPv6 spellings.
  const canonical = new URL(`http://[${normalized}]/`).hostname.slice(1, -1);
  if (!canonical.startsWith('::ffff:')) return canonical;

  const mapped = canonical.slice('::ffff:'.length);
  if (isIP(mapped) === 4) return mapped;
  const octets = mapped.split(':');
  if (octets.length !== 2 || octets.some((part) => !/^[0-9a-f]{1,4}$/u.test(part))) {
    return canonical;
  }
  const high = Number.parseInt(octets[0] ?? '', 16);
  const low = Number.parseInt(octets[1] ?? '', 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * Express ingress middleware. `main.ts` mounts this after request-id/CORS/log
 * metrics setup but before JSON or urlencoded body parsing, so rejected requests
 * pay neither parser nor controller/guard/database work and still get the
 * standard error envelope and response headers.
 */
@Injectable()
export class GlobalHttpRateLimitMiddleware {
  constructor(private readonly limiter: GlobalHttpRateLimiter) {}

  use(
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    const ip = resolveGlobalHttpRateLimitClientIp(request);
    void this.limiter.consume(ip).then(
      (decision) => {
        if (decision.allowed) {
          next();
          return;
        }
        const retryAfterSeconds = decision.retryAfterSeconds ?? 60;
        this.writeError(
          request,
          response,
          new HttpException(
            {
              code: 'GLOBAL_HTTP_RATE_LIMITED',
              message: 'Too many requests, try again later',
              details: { retryAfterSeconds },
            },
            HttpStatus.TOO_MANY_REQUESTS,
          ),
          retryAfterSeconds,
        );
      },
      () => {
        const unavailable = createGlobalHttpRateLimitUnavailableException();
        const body = unavailable.getResponse();
        const details =
          typeof body === 'object' && body !== null && 'details' in body
            ? (body as { details?: { retryAfterSeconds?: unknown } }).details
            : undefined;
        const retryAfterSeconds =
          typeof details?.retryAfterSeconds === 'number'
            ? details.retryAfterSeconds
            : 30;
        this.writeError(request, response, unavailable, retryAfterSeconds);
      },
    ).catch(next);
  }

  private writeError(
    request: Request,
    response: Response,
    exception: HttpException,
    retryAfterSeconds: number,
  ): void {
    const requestId = getRequestId() ?? resolveRequestId(request.headers);
    response.setHeader('Retry-After', String(Math.ceil(retryAfterSeconds)));
    response.setHeader('Cache-Control', 'no-store');
    response
      .status(exception.getStatus())
      .json(toStandardErrorResponse(exception, requestId));
  }
}
