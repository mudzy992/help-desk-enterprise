import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UsersError } from './users.error';

export function mapUsersError(error: unknown): never {
  if (!(error instanceof UsersError)) {
    throw error;
  }
  if (
    error.code === 'USER_NOT_FOUND' ||
    error.code === 'ROLE_NOT_FOUND' ||
    error.code === 'USER_ROLE_NOT_FOUND' ||
    error.code === 'ORGANIZATIONAL_UNIT_NOT_FOUND' ||
    error.code === 'SERVICE_NOT_FOUND' ||
    error.code === 'DIRECTORY_IDENTITY_NOT_FOUND'
  ) {
    throw new NotFoundException({
      code: error.code,
      message: 'Resource was not found',
    });
  }
  if (
    error.code === 'EMAIL_CONFLICT' ||
    error.code === 'DIRECTORY_IDENTITY_CONFLICT' ||
    error.code === 'DIRECTORY_ACCOUNT_NOT_LOCAL' ||
    error.code === 'USER_INACTIVE' ||
    error.code === 'LAST_SUPER_ADMIN_REQUIRED' ||
    error.code === 'SUPER_ADMIN_LOCAL_IDENTITY_REQUIRED'
  ) {
    throw new ConflictException({
      code: error.code,
      message:
        error.code === 'DIRECTORY_IDENTITY_CONFLICT'
          ? 'Directory identity is already linked to another user'
          : error.code === 'DIRECTORY_ACCOUNT_NOT_LOCAL'
            ? 'Directory accounts cannot be reset directly. Unlink the directory identity first.'
            : error.code === 'USER_INACTIVE'
              ? 'Activate the user account before resetting its password.'
              : error.code === 'LAST_SUPER_ADMIN_REQUIRED'
                ? 'At least one active SuperAdmin account must remain.'
                : error.code === 'SUPER_ADMIN_LOCAL_IDENTITY_REQUIRED'
                  ? 'SuperAdmin roles require an active local-only account with no linked directory identity.'
                  : 'A user with this email already exists',
    });
  }
  if (error.code === 'HAS_OPEN_TICKETS' || error.code === 'DELETE_RESTRICTED') {
    throw new ConflictException({
      code: error.code,
      message:
        error.code === 'DELETE_RESTRICTED'
          ? 'User cannot be deleted while historical records still reference it'
          : 'User cannot be deleted while it has open tickets',
      /*
        W2.46 (`BA-users-08`): `formatErrorResponse` keeps only `code/message/details/requestId`, so
        the inventory has to live under `details` or the client never sees it (W2.41 learned this
        the hard way).
      */
      ...(Object.keys(error.details).length > 0 ? { details: { ...error.details } } : {}),
    });
  }
  if (
    error.code === 'INVALID_INPUT' ||
    error.code === 'USER_ALREADY_DIRECTORY_LINKED'
  ) {
    throw new BadRequestException({
      code: error.code,
      message: 'User input is invalid',
    });
  }
  if (error.code === 'TEMPORARY_PASSWORD_GENERATION_FAILED') {
    // Paket 5.4.0-d (M5): the Pwned Passwords check refused every candidate
    // that was drawn. Nothing was stored; the reset can simply be retried.
    throw new ServiceUnavailableException({
      code: error.code,
      message: 'The temporary password could not be generated safely; try again',
    });
  }
  if (
    error.code === 'SUPER_ADMIN_GRANT_FORBIDDEN' ||
    error.code === 'SUPER_ADMIN_DIRECTORY_LINK_FORBIDDEN'
  ) {
    throw new ForbiddenException({
      code: error.code,
      message:
        error.code === 'SUPER_ADMIN_DIRECTORY_LINK_FORBIDDEN'
          ? 'SuperAdmin accounts cannot be linked to a directory identity'
          : 'Only SuperAdmin can assign the SuperAdmin role',
    });
  }
  throw new ForbiddenException({
    code: error.code,
    message: 'Authorization failed',
  });
}
