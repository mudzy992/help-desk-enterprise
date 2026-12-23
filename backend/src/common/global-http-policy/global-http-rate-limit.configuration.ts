import { readExplicitSecret } from '../security/read-explicit-secret';

export type GlobalHttpRateLimitConfiguration = {
  readonly enabled: boolean;
  readonly windowSeconds: number;
  readonly requestsPerWindow: number;
  /** Independent, tighter budget for the anonymous /health route family (fixed 60 s window). */
  readonly healthRequestsPerWindow: number;
  /** Shared, purpose-specific HMAC key; production requires exactly 32 base64 bytes. */
  readonly keySecret: Buffer | null;
};

export const globalHttpRateLimitTokens = {
  configuration: Symbol('GlobalHttpRateLimitConfiguration'),
} as const;

export const defaultGlobalHttpRateLimitConfiguration: GlobalHttpRateLimitConfiguration = {
  enabled: true,
  windowSeconds: 60,
  requestsPerWindow: 3_000,
  healthRequestsPerWindow: 300,
  keySecret: null,
};

/** Health routes keep a fixed minute window and a hard ceiling independent of the general API budget. */
export const healthHttpRateLimitWindowSeconds = 60;

export const globalHttpRateLimitBounds = {
  windowSeconds: { min: 10, max: 3_600 },
  requestsPerWindow: { min: 10, max: 100_000 },
  healthRequestsPerWindow: { min: 1, max: 300 },
} as const;

/**
 * Cardinality is bounded independently of request volume. Redis stores one hash
 * per active fixed window, at most this many HMAC identity fields plus one shared
 * overflow field. Process-local fallback is smaller by design.
 */
export const globalHttpRateLimitCardinality = {
  maximumTrackedClientsPerRedisWindow: 25_000,
  maximumTrackedHealthClientsPerRedisWindow: 10_000,
  maximumProcessLocalEntries: 10_000,
  maximumHealthProcessLocalEntries: 2_000,
  redisKeyExpiryGraceSeconds: 2,
  /** At most three global-window keys plus three fixed health-window keys coexist. */
  maximumOverlappingRedisWindowKeys: 6,
} as const;

type Environment = Record<string, string | undefined>;

/**
 * The API-wide budget is a deployment control, not an admin setting. Malformed
 * numeric values retain the secure defaults; only an explicit false/0/off/no
 * disables the limiter. The HMAC key is purpose-specific and shared by every
 * API replica so the same client address resolves to the same Redis field.
 */
export function loadGlobalHttpRateLimitConfiguration(
  environment: Environment = process.env,
): GlobalHttpRateLimitConfiguration {
  const defaults = defaultGlobalHttpRateLimitConfiguration;
  const explicitKey = readExplicitSecret(
    environment.GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET,
  );
  return {
    enabled: parseEnabled(environment.GLOBAL_HTTP_RATE_LIMIT_ENABLED),
    windowSeconds: parseBoundedInteger(
      environment.GLOBAL_HTTP_RATE_LIMIT_WINDOW_SECONDS,
      defaults.windowSeconds,
      globalHttpRateLimitBounds.windowSeconds,
    ),
    requestsPerWindow: parseBoundedInteger(
      environment.GLOBAL_HTTP_RATE_LIMIT_REQUESTS_PER_WINDOW,
      defaults.requestsPerWindow,
      globalHttpRateLimitBounds.requestsPerWindow,
    ),
    healthRequestsPerWindow: parseBoundedInteger(
      environment.GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW,
      defaults.healthRequestsPerWindow,
      globalHttpRateLimitBounds.healthRequestsPerWindow,
    ),
    keySecret: explicitKey?.bytes ?? null,
  };
}

function parseEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim().length === 0) {
    return true;
  }
  return !['false', '0', 'off', 'no'].includes(raw.trim().toLowerCase());
}

function parseBoundedInteger(
  raw: string | undefined,
  fallback: number,
  bounds: { readonly min: number; readonly max: number },
): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < bounds.min ||
    parsed > bounds.max
  ) {
    return fallback;
  }
  return parsed;
}
