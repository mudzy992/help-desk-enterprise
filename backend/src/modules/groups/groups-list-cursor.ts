import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';

/*
  W2.61 (`BA-groups-09`): keyset cursors for the two group reads.

  A page is addressed by the values of its ordering key, never by an offset:
  an insert between two requests can therefore shift a row into the next page,
  but it can never make a row appear twice or disappear from both pages.

  `filterKey` pins the cursor to the filters (and to the caller's scope) it was
  issued under. A cursor minted for a different organizational unit or for a
  different principal scope is rejected, so a page cannot be replayed into a
  subtree the caller was not allowed to enumerate.
*/
export type GroupListCursor = {
  readonly path: string;
  readonly name: string;
  readonly id: string;
  readonly filterKey: string;
};

export type GroupMemberCursor = {
  readonly createdAt: string;
  readonly id: string;
  readonly filterKey: string;
};

/** Stable digest of everything that must not change between two pages. */
export function groupListFilterKey(input: {
  readonly organizationalUnitId: string | null;
  readonly scopeUnitIds: readonly string[] | null;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        organizationalUnitId: input.organizationalUnitId,
        scopeUnitIds:
          input.scopeUnitIds === null
            ? null
            : [...new Set(input.scopeUnitIds)].sort(),
      }),
    )
    .digest('hex');
}

export function encodeGroupListCursor(cursor: GroupListCursor): string {
  return encode({ kind: 'group-list-v1', ...cursor });
}

export function decodeGroupListCursor(
  value: string | undefined,
  expectedFilterKey: string,
): GroupListCursor | null {
  const decoded = decode(value, 'group-list-v1', expectedFilterKey);
  if (decoded === null) return null;
  if (
    !isNonEmptyString(decoded.path) ||
    !isNonEmptyString(decoded.name) ||
    !isNonEmptyString(decoded.id)
  ) {
    throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
  }
  return {
    path: decoded.path,
    name: decoded.name,
    id: decoded.id,
    filterKey: expectedFilterKey,
  };
}

export function encodeGroupMemberCursor(cursor: GroupMemberCursor): string {
  return encode({ kind: 'group-member-list-v1', ...cursor });
}

export function decodeGroupMemberCursor(
  value: string | undefined,
  expectedFilterKey: string,
): GroupMemberCursor | null {
  const decoded = decode(value, 'group-member-list-v1', expectedFilterKey);
  if (decoded === null) return null;
  const createdAt = decoded.createdAt;
  if (
    !isNonEmptyString(createdAt) ||
    Number.isNaN(Date.parse(createdAt)) ||
    !isNonEmptyString(decoded.id)
  ) {
    throw invalidCursor('INVALID_GROUP_MEMBER_CURSOR');
  }
  return { createdAt, id: decoded.id, filterKey: expectedFilterKey };
}

function encode(value: Record<string, string>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decode(
  value: string | undefined,
  kind: string,
  expectedFilterKey: string,
): Record<string, string> | null {
  if (value === undefined) return null;
  if (value.length === 0 || value.length > 1024) {
    throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
  }
  try {
    const text = Buffer.from(value, 'base64url').toString('utf8');
    // Reject anything that is not its own canonical encoding, so two different
    // strings can never decode to the same page position.
    if (Buffer.from(text, 'utf8').toString('base64url') !== value) {
      throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
    }
    const decoded: unknown = JSON.parse(text);
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
    }
    const record = decoded as Record<string, unknown>;
    if (
      record.kind !== kind ||
      record.filterKey !== expectedFilterKey ||
      Object.values(record).some((entry) => typeof entry !== 'string')
    ) {
      throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
    }
    return record as Record<string, string>;
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw invalidCursor('INVALID_GROUP_LIST_CURSOR');
  }
}

function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalidCursor(code: string): BadRequestException {
  return new BadRequestException(code);
}
