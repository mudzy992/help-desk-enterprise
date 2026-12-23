import { settingKeys } from './setting-keys';

/**
 * The private ops setting remains the source of truth. Its Redis mirror lets the
 * HTTP probe and the database-free worker CLI apply the same threshold without
 * adding a PostgreSQL dependency to the container healthcheck.
 */
export const workerHeartbeatStaleSecondsSettingKey =
  settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds;
export const workerHeartbeatStaleSecondsRedisKey =
  'ops:thresholds:worker-heartbeat-stale-seconds' as const;

export const workerHeartbeatStaleSecondsDefault = 120;
export const workerHeartbeatStaleSecondsMinimum = 30;
export const workerHeartbeatStaleSecondsMaximum = 900;

/**
 * Redis stores scalar settings as strings while SettingsService returns numbers.
 * Accept only canonical decimal integers in the registry's configured range;
 * missing, malformed, or out-of-range mirrors use the registry default.
 */
export function resolveWorkerHeartbeatStaleSeconds(value: unknown): number {
  const candidate =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/u.test(value)
        ? Number(value)
        : Number.NaN;
  if (
    !Number.isSafeInteger(candidate) ||
    candidate < workerHeartbeatStaleSecondsMinimum ||
    candidate > workerHeartbeatStaleSecondsMaximum
  ) {
    return workerHeartbeatStaleSecondsDefault;
  }
  return candidate;
}

export type WorkerHeartbeatStaleSecondsRedisWriter = {
  set(key: string, value: string): Promise<unknown>;
};

/** Best-effort materialization; a settings save must not fail because Redis is down. */
export async function cacheWorkerHeartbeatStaleSeconds(
  redis: WorkerHeartbeatStaleSecondsRedisWriter | undefined,
  value: unknown,
): Promise<void> {
  if (redis === undefined) return;
  try {
    await redis.set(
      workerHeartbeatStaleSecondsRedisKey,
      String(resolveWorkerHeartbeatStaleSeconds(value)),
    );
  } catch {
    // PostgreSQL remains authoritative. The startup/periodic sync retries later.
  }
}
