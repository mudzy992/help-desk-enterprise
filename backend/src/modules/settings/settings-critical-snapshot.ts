import {
  readFreshListingValue,
  rememberSettingValue,
  resetSettingsSnapshots,
  readSettingsSnapshotCount,
} from './settings-snapshot';

/**
 * W3.26 (`BA-settings-02`, second pass): the enforcement-critical read.
 *
 * W3.25 read the critical keys with their own `findMany` per request, next to the
 * listing the request already paid for. That was correct and it cost a second
 * `AppSetting` query on every request that enforces a policy - visible in the
 * smoke's query budget (3.04 per request against a 2.1 gate), and a price with
 * no benefit: the listing contains the same rows.
 *
 * The read now forces the request's listing to be **fresh** (drops the
 * cross-request copy, lists once) and answers from it. Same freshness guarantee -
 * the value comes from the database during this request, not from a snapshot
 * another request loaded - one query instead of two, and every other settings read
 * in the request benefits from the same snapshot.
 *
 * The set of keys is deliberately small and named in one place
 * (`settings-critical-keys.ts`): a key belongs here when a **stale value changes a
 * decision**, not when the value is important.
 */

type CriticalSettingSource = {
  readonly appSetting: {
    findMany: (args: {
      readonly select: { readonly key: true; readonly value: true };
    }) => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
  };
};

/**
 * Returns the stored value for a critical key, read fresh in this request.
 *
 * `listed: false` means there was no listing to answer from (no request id, a
 * client that cannot list rows, a failed query) - the caller then does its own
 * single read, exactly as before, so this can never change behaviour except by
 * being fresher.
 */
export async function readCriticalSettingValue(
  prisma: CriticalSettingSource,
  key: string,
): Promise<
  { readonly listed: false } | { readonly listed: true; readonly value: unknown }
> {
  return readFreshListingValue({ prisma, key });
}

/**
 * A critical key written during this request must be visible to the rest of it:
 * the interceptor's decision and the mutation it guards run in the same request.
 */
export function rememberCriticalSettingValue(key: string, value: unknown): void {
  rememberSettingValue(key, value);
}

/** Test helper: drops every per-request snapshot (and the shared listing). */
export function resetCriticalSnapshots(): void {
  resetSettingsSnapshots();
}

/** Test helper: how many requests currently hold a listing. */
export function readCriticalSnapshotCount(): number {
  return readSettingsSnapshotCount();
}

/** Kept for the existing tests: the listing keeps at most this many requests. */
export const maxCriticalSnapshots = 200;
