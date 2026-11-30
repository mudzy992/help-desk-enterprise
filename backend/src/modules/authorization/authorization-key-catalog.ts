import {
  allAuthorizationRoleKeys,
  allPermissionKeys,
  type AuthorizationRoleKey,
  type PermissionKey,
} from './authorization.constants';

/**
 * W2.55 (`BA-authorization-06`): the runtime half of the catalog contract.
 *
 * The compiler already refuses a decorator argument that is not in the catalog —
 * as long as the argument is a literal or a catalog constant. It cannot help when
 * a token reaches the policy metadata another way: a spread of a `string[]`, a
 * value read from configuration, a `SetMetadata` written by hand, or a call with
 * `as never` in a test. Every such token used to travel into the evaluator, where
 * the only test was "is it blank"; the SuperAdmin bypass then allowed **any**
 * non-empty token, so a typo locked normal users out and stayed invisible for the
 * account that could fix it.
 *
 * This module is the single answer to "is this token real?", used at decoration
 * time (throw, so the process cannot start with a typo) and available to the
 * evaluator for the request-time deny.
 */
const permissionKeySet: ReadonlySet<string> = new Set(allPermissionKeys);
const roleKeySet: ReadonlySet<string> = new Set<string>(allAuthorizationRoleKeys);

export function isPermissionKey(token: string): token is PermissionKey {
  return permissionKeySet.has(token);
}

export function isAuthorizationRoleKey(token: string): token is AuthorizationRoleKey {
  return roleKeySet.has(token);
}

/** Tokens in `tokens` that are not in the permission catalog, in input order. */
export function unknownPermissionKeys(tokens: readonly string[]): readonly string[] {
  return tokens.filter((token) => !isPermissionKey(token));
}

/** Tokens in `tokens` that are not one of the seven system roles, in input order. */
export function unknownRoleKeys(tokens: readonly string[]): readonly string[] {
  return tokens.filter((token) => !isAuthorizationRoleKey(token));
}

/**
 * Thrown while the module graph loads. It is deliberately an `Error` and not an
 * HTTP exception: a decorator with an unknown token is a programming defect, and
 * the correct behavior is "this build does not start", exactly like a missing
 * required setting. The message names the token and where it came from, because
 * the person who sees it is reading a stack trace, not an API response.
 */
export class UnknownAuthorizationTokenError extends Error {
  constructor(
    readonly kind: 'permission' | 'role',
    readonly tokens: readonly string[],
    readonly source: string,
  ) {
    super(
      `Unknown authorization ${kind} ${tokens.length === 1 ? 'token' : 'tokens'} ` +
        `${tokens.map((token) => JSON.stringify(token)).join(', ')} in ${source}; ` +
        `not present in the catalog`,
    );
    this.name = 'UnknownAuthorizationTokenError';
  }
}

export function assertKnownPermissionKeys(
  tokens: readonly string[],
  source: string,
): asserts tokens is readonly PermissionKey[] {
  const unknown = unknownPermissionKeys(tokens);
  if (unknown.length > 0) {
    throw new UnknownAuthorizationTokenError('permission', unknown, source);
  }
}

export function assertKnownRoleKeys(
  tokens: readonly string[],
  source: string,
): asserts tokens is readonly AuthorizationRoleKey[] {
  const unknown = unknownRoleKeys(tokens);
  if (unknown.length > 0) {
    throw new UnknownAuthorizationTokenError('role', unknown, source);
  }
}
