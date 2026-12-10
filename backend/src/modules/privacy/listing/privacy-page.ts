import { privacyErrorCodes } from '../privacy.constants';
import { PrivacyError } from '../privacy.error';

/**
 * W3.54 (`BA-privacy-11`): every privacy listing answers the same questions —
 * "what did I get, how much is there in total, and where do I continue?".
 *
 * The old surfaces returned a fixed `take` and nothing else, so the two-hundred-
 * and-first data-subject request (or the fifty-first retention run) existed in the
 * database and was unreachable through the API. A cursor is opaque to the client,
 * documented as such, and encodes the **sort tuple** the query already orders by,
 * which is what makes the next page exact: no duplicates, no skipped rows, even
 * while new rows are being written.
 */
export type PrivacyPageQuery = {
  readonly cursor?: string;
  readonly limit?: number;
};

export type PrivacyPage<T> = {
  readonly items: readonly T[];
  /** Rows matching the filter, cursor excluded. */
  readonly total: number;
  readonly limit: number;
  /** Opaque token for the next page; `null` when this page is the last one. */
  readonly nextCursor: string | null;
  /** Work that is waiting (open requests, queued runs …), when the surface has it. */
  readonly backlog?: number;
};

export const privacyPageLimits = {
  /** Enough for an overview screen, small enough to stay one round trip. */
  default: 50,
  maximum: 200,
} as const;

export type PrivacyCursor = {
  /** Sort key of the last row on the page (ISO instant, as stored). */
  readonly k: string;
  /** Tie-breaker: the row id, so equal instants never collide. */
  readonly id: string;
};

export function clampPrivacyLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return privacyPageLimits.default;
  const integer = Math.trunc(limit);
  if (integer < 1) return 1;
  return Math.min(integer, privacyPageLimits.maximum);
}

export function encodePrivacyCursor(cursor: PrivacyCursor): string {
  return Buffer.from(JSON.stringify({ k: cursor.k, i: cursor.id }), 'utf8').toString('base64url');
}

/** `null` = first page; a malformed cursor is a client error, never a silent restart. */
export function decodePrivacyCursor(raw: string | undefined): PrivacyCursor | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const invalid = () => new PrivacyError(privacyErrorCodes.invalidInput, { field: 'cursor' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalid();
  const value = parsed as Record<string, unknown>;
  const k = value.k;
  const id = value.i;
  if (typeof k !== 'string' || k.length === 0 || typeof id !== 'string' || id.length === 0) throw invalid();
  if (Number.isNaN(new Date(k).getTime())) throw invalid();
  return { k, id };
}

/**
 * Turns `limit + 1` fetched rows into a page. The extra row is the whole trick:
 * its presence is what proves there is a next page, and it is dropped again.
 */
export function toPrivacyPage<T>(input: {
  readonly rows: readonly T[];
  readonly limit: number;
  readonly total: number;
  readonly cursorOf: (row: T) => PrivacyCursor;
  readonly backlog?: number;
}): PrivacyPage<T> {
  const hasMore = input.rows.length > input.limit;
  const items = hasMore ? input.rows.slice(0, input.limit) : [...input.rows];
  const last = items.at(-1);
  return {
    items,
    total: input.total,
    limit: input.limit,
    nextCursor: hasMore && last !== undefined ? encodePrivacyCursor(input.cursorOf(last)) : null,
    ...(input.backlog === undefined ? {} : { backlog: input.backlog }),
  };
}

/**
 * Keyset predicate for one sort tuple: rows strictly after `cursor` in the
 * direction the list is ordered. Two comparisons, never an offset — an offset
 * silently repeats or skips rows when somebody inserts while the operator reads.
 *
 * The result is its own `OR` block, so it must be placed inside `AND` together
 * with the caller's filter. Spreading it next to a filter that already uses `OR`
 * (the candidate register does) would silently drop half of the filter.
 */
export function privacyCursorWhere(
  field: string,
  cursor: PrivacyCursor | null,
  direction: 'asc' | 'desc',
): Record<string, unknown> {
  if (cursor === null) return {};
  const value = new Date(cursor.k);
  const after = direction === 'asc' ? 'gt' : 'lt';
  return {
    OR: [
      { [field]: { [after]: value } },
      { AND: [{ [field]: value }, { id: { [after]: cursor.id } }] },
    ],
  };
}
