import type { IncomingHttpHeaders } from 'node:http';

/** Health endpoints are public infrastructure routes, not arbitrary API paths. */
export function isHealthRoutePath(path: string | undefined | null): boolean {
  if (typeof path !== 'string') return false;
  const pathname = path.split('?', 1)[0] ?? '';
  // Express route matching is case-insensitive by default; normalize here too so
  // mixed-case paths cannot reach a health controller outside the stricter quota.
  const normalized = (pathname.replace(/\/+$/u, '') || '/').toLowerCase();
  return normalized === '/health' || normalized.startsWith('/health/');
}

/** Only the read-only probe methods and an actual CORS preflight are supported. */
export function isHealthRouteMethodAllowed(
  method: string,
  headers: IncomingHttpHeaders,
): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === 'GET' || normalizedMethod === 'HEAD') return true;
  if (normalizedMethod !== 'OPTIONS') return false;
  const requestedMethod = headers['access-control-request-method'];
  return (
    typeof requestedMethod === 'string' &&
    ['GET', 'HEAD'].includes(requestedMethod.trim().toUpperCase())
  );
}

/** Health endpoints have a zero-byte request-body contract; reject before parsers run. */
export function healthRequestHasBody(headers: IncomingHttpHeaders): boolean {
  if (headers['transfer-encoding'] !== undefined) return true;
  const contentLength = headers['content-length'];
  if (contentLength === undefined) return false;
  if (Array.isArray(contentLength)) return true;
  const normalized = contentLength.trim();
  if (!/^\d+$/u.test(normalized)) return true;
  return /[1-9]/u.test(normalized);
}
