import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { GroupsError } from './groups.error';
import type { GroupsErrorCode } from './groups.error';
import { translateGroupPrismaError } from './prisma-group-error';

const notFoundCodes: readonly GroupsErrorCode[] = [
  'NOT_FOUND',
  'USER_NOT_FOUND',
  'ORGANIZATIONAL_UNIT_NOT_FOUND',
  'MEMBER_NOT_FOUND',
];

const conflictCodes: readonly GroupsErrorCode[] = [
  'DUPLICATE_KEY',
  'MEMBER_ALREADY_EXISTS',
  'USER_NOT_ELIGIBLE',
  'HAS_DEPENDENCIES',
  'LAST_FALLBACK_GROUP',
  'FALLBACK_CONFLICT',
  'FLAG_IN_USE',
];

const messages: Record<GroupsErrorCode, string> = {
  NOT_FOUND: 'Group was not found',
  USER_NOT_FOUND: 'User was not found',
  ORGANIZATIONAL_UNIT_NOT_FOUND: 'Organizational unit was not found',
  INVALID_NAME: 'Group name is invalid',
  DUPLICATE_KEY: 'Group key already exists',
  MEMBER_ALREADY_EXISTS: 'User is already a member of this group',
  USER_NOT_ELIGIBLE:
    'An inactive, directory-deactivated or anonymized account cannot join a group',
  MEMBER_NOT_FOUND: 'User is not a member of this group',
  HAS_DEPENDENCIES:
    'Cannot delete a group that other records still depend on',
  LAST_FALLBACK_GROUP:
    'Cannot remove the only fallback group of this organizational unit; designate a replacement first',
  FALLBACK_CONFLICT:
    'Another fallback group for this organizational unit was set at the same time; retry the request',
  FLAG_IN_USE:
    'The flag cannot be cleared while the group still carries active records of that kind or is the last group of that kind',
  FORBIDDEN: 'Authorization failed',
};

export function mapGroupsError(error: unknown): HttpException {
  /*
    W2.41 (`BA-groups-06`): a lost read-before-write race arrives here as a Prisma
    error, not as a `GroupsError`. Only the three indexes this module can actually
    lose a race on are translated (see `prisma-group-error.ts`); anything else is
    rethrown unchanged, so a real bug is never disguised as „already exists“.
  */
  const domainError =
    error instanceof GroupsError ? error : translateGroupPrismaError(error);
  if (domainError === null) {
    throw error;
  }
  /*
    W2.41: the wire body is `{ code, message, details, requestId }` — `details` is
    the only place a reason survives `format-error-response`. Spreading the fields
    at the top level looked right in unit tests (they read `getResponse()`) and
    silently dropped `reason`/`flag` on the wire; E2E spec 38 caught it. Blockers
    follow the same convention as organizational units: `details.blockers`.
  */
  const body = {
    code: domainError.code,
    message: messages[domainError.code],
    details: {
      ...domainError.details,
      ...(domainError.blockers.length > 0 ? { blockers: domainError.blockers } : {}),
    },
  };
  if (notFoundCodes.includes(domainError.code)) {
    return new NotFoundException(body);
  }
  if (conflictCodes.includes(domainError.code)) {
    return new ConflictException(body);
  }
  if (domainError.code === 'FORBIDDEN') {
    return new ForbiddenException(body);
  }
  return new BadRequestException(body);
}
