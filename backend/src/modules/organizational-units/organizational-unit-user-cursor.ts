import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';

/*
  W2.63 (`BA-organizational-units-08`): keyset cursor for
  `GET /organizational-units/:id/users`.

  The user list used to be "every mapped user, ordered by display name". On a
  large unit that is an unbounded response; with a page it is at most
  `userListMaximumTake` rows. The cursor is the ordering key of the last row
  (`displayName`, then `id`), never an offset: a user mapped into the unit
  between two pages cannot make another user appear twice or vanish from both
  pages.

  `filterKey` pins the cursor to the unit it was issued for. A cursor minted for
  unit A cannot be replayed against unit B — the OU guard decides access per
  unit, so a cursor that outlived its unit would be a way around that check.
*/
export type OrganizationalUnitUserCursor = {
  readonly displayName: string;
  readonly id: string;
  readonly filterKey: string;
};

export function organizationalUnitUserFilterKey(organizationalUnitId: string): string {
  return createHash('sha256').update(JSON.stringify({ organizationalUnitId })).digest('hex');
}

export function encodeOrganizationalUnitUserCursor(cursor: OrganizationalUnitUserCursor): string {
  return Buffer.from(
    JSON.stringify({ kind: 'ou-user-list-v1', ...cursor }),
    'utf8',
  ).toString('base64url');
}

export function decodeOrganizationalUnitUserCursor(
  value: string | undefined,
  expectedFilterKey: string,
): OrganizationalUnitUserCursor | null {
  if (value === undefined) return null;
  if (value.length === 0 || value.length > 1024) throw invalidCursor();
  try {
    const text = Buffer.from(value, 'base64url').toString('utf8');
    // Reject anything that is not its own canonical encoding, so two different
    // strings can never decode to the same page position.
    if (Buffer.from(text, 'utf8').toString('base64url') !== value) throw invalidCursor();
    const decoded: unknown = JSON.parse(text);
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      throw invalidCursor();
    }
    const record = decoded as Record<string, unknown>;
    if (
      record.kind !== 'ou-user-list-v1' ||
      record.filterKey !== expectedFilterKey ||
      typeof record.displayName !== 'string' ||
      record.displayName.length === 0 ||
      typeof record.id !== 'string' ||
      record.id.length === 0
    ) {
      throw invalidCursor();
    }
    return {
      displayName: record.displayName,
      id: record.id,
      filterKey: expectedFilterKey,
    };
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw invalidCursor();
  }
}

function invalidCursor(): BadRequestException {
  return new BadRequestException('INVALID_ORGANIZATIONAL_UNIT_USER_CURSOR');
}
