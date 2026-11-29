export type UsersErrorCode =
  | 'USER_NOT_FOUND'
  | 'ROLE_NOT_FOUND'
  | 'USER_ROLE_NOT_FOUND'
  | 'ORGANIZATIONAL_UNIT_NOT_FOUND'
  | 'SERVICE_NOT_FOUND'
  | 'SUPER_ADMIN_GRANT_FORBIDDEN'
  | 'LAST_SUPER_ADMIN_REQUIRED'
  | 'USER_INACTIVE'
  | 'FORBIDDEN'
  | 'INVALID_INPUT'
  | 'EMAIL_CONFLICT'
  | 'HAS_OPEN_TICKETS'
  | 'DELETE_RESTRICTED'
  | 'DIRECTORY_ACCOUNT_NOT_LOCAL'
  | 'DIRECTORY_IDENTITY_NOT_FOUND'
  | 'DIRECTORY_IDENTITY_CONFLICT'
  | 'USER_ALREADY_DIRECTORY_LINKED'
  | 'SUPER_ADMIN_DIRECTORY_LINK_FORBIDDEN'
  | 'SUPER_ADMIN_LOCAL_IDENTITY_REQUIRED'
  // Paket 5.4.0-d (M5): every drawn temporary password was reported as
  // compromised, so no candidate could be stored (the check is unusable).
  | 'TEMPORARY_PASSWORD_GENERATION_FAILED';

export class UsersError extends Error {
  constructor(
    readonly code: UsersErrorCode,
    /**
     * W2.46 (`BA-users-08`): a refused delete carries its per-relation inventory so the caller can
     * act on it (`details.blockers`) instead of reading a generic „cannot delete“.
     */
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(code);
    this.name = 'UsersError';
  }
}
