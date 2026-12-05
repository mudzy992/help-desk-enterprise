import {
  configSnapshotLimits,
  configVersioningErrorCodes,
} from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigVersionResponse } from './config-versioning.types';

/**
 * W3.67 (`BA-config-versioning-15`): `GET /config-versions` returned the whole table.
 *
 * Every row carries a full snapshot, so the answer grew with the installation: a year of
 * weekly captures is ~50 multi-hundred-kilobyte rows, and the screen only ever shows the
 * newest handful. The table is ordered by `version` — unique, immutable, allocated under
 * a lock (W3.32) — so the cursor is "the version to continue below". It stays correct
 * while new versions appear above the page, and a page cannot skip or repeat a row
 * because the ordering column never changes.
 */
export type ConfigVersionPageQuery = {
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: ConfigVersionResponse['status'];
};

export function configVersionPageLimit(requested: number | undefined): number {
  const fallback = configSnapshotLimits.listPageDefault;
  const maximum = configSnapshotLimits.listPageMax;
  if (requested === undefined) return fallback;
  if (!Number.isFinite(requested)) return fallback;
  return Math.min(Math.max(Math.trunc(requested), 1), maximum);
}

/**
 * A cursor is a version number or it is nothing. Anything else (a version from another
 * installation, a stale URL, a hand-edited query string) is refused with its own code
 * instead of silently starting from the first page - "the page you asked for does not
 * exist" and "here is page one" are different answers.
 */
export function readConfigVersionPageCursor(cursor: string | undefined): number | null {
  if (cursor === undefined) return null;
  if (!/^[1-9][0-9]{0,9}$/u.test(cursor)) {
    throw new ConfigVersioningError(configVersioningErrorCodes.invalidCursor);
  }
  const value = Number(cursor);
  if (!Number.isSafeInteger(value) || value > 2_147_483_647) {
    throw new ConfigVersioningError(configVersioningErrorCodes.invalidCursor);
  }
  return value;
}

export function toConfigVersionPage(
  rows: readonly ConfigVersionResponse[],
  hasMore: boolean,
): { items: readonly ConfigVersionResponse[]; hasMore: boolean; nextCursor: string | null } {
  const last = rows[rows.length - 1];
  return {
    items: rows,
    hasMore,
    nextCursor: hasMore && last !== undefined ? String(last.version) : null,
  };
}
