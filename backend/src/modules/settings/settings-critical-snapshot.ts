import { getRequestId } from '../../common/request-context/request-context.storage';
import { securityCriticalSettingKeys } from './settings-critical-keys';

/**
 * W3.25 (`BA-settings-02`): a per-request, **always fresh** read of the
 * enforcement-critical settings.
 *
 * The price of freshness is one query, so it is paid once per request (the whole
 * set at once) and never per key: the admin read-only interceptor reads four of
 * these keys and used to make four separate `findUnique` calls before the shared
 * listing existed. Outside a request (boot, workers, scripts) there is no cache
 * to bypass and the caller's own single read is used.
 *
 * The set is deliberately small and named in one place
 * (`settings-critical.keys.ts`): adding a key here means "a stale value is a
 * security decision", not "this value is important".
 */

type CriticalSnapshotSource = {
  readonly appSetting: {
    findMany: (args: {
      readonly where: { readonly key: { readonly in: readonly string[] } };
      readonly select: { readonly key: true; readonly value: true };
    }) => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
  };
};

/** In-flight requests that already paid for the fresh read. */
const snapshots = new Map<string, Map<string, unknown>>();
export const maxCriticalSnapshots = 200;

/**
 * Returns the stored value for a critical key, read fresh in this request.
 * `null` means "the table could not be listed" — the caller then does its own
 * single read, exactly as before, so the optimisation can never change
 * behaviour except by being fresher.
 */
export async function readCriticalSettingValue(
  prisma: CriticalSnapshotSource,
  key: string,
): Promise<{ readonly listed: false } | { readonly listed: true; readonly value: unknown }> {
  const requestId = getRequestId();
  if (requestId === undefined) return { listed: false };
  if (typeof prisma?.appSetting?.findMany !== 'function') return { listed: false };
  let snapshot = snapshots.get(requestId);
  if (snapshot === undefined) {
    try {
      const rows = await prisma.appSetting.findMany({
        where: { key: { in: securityCriticalSettingKeys } },
        select: { key: true, value: true },
      });
      snapshot = new Map(rows.map((row) => [row.key, row.value] as const));
    } catch {
      return { listed: false };
    }
    snapshots.set(requestId, snapshot);
    trimSnapshots();
  }
  return { listed: true, value: snapshot.get(key) };
}

/**
 * A critical key written during this request must be visible to the rest of it:
 * the interceptor's decision and the mutation it guards run in the same request.
 */
export function rememberCriticalSettingValue(key: string, value: unknown): void {
  const requestId = getRequestId();
  if (requestId === undefined) return;
  snapshots.get(requestId)?.set(key, value);
}

/** Test helper: drops every per-request critical snapshot. */
export function resetCriticalSnapshots(): void {
  snapshots.clear();
}

/** Test helper: how many requests currently hold a critical snapshot. */
export function readCriticalSnapshotCount(): number {
  return snapshots.size;
}

function trimSnapshots(): void {
  while (snapshots.size > maxCriticalSnapshots) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) return;
    snapshots.delete(oldest);
  }
}
