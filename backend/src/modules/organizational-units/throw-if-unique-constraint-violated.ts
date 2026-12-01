import { OrganizationalUnitError } from './organizational-unit.error';
import type { OrganizationalUnitErrorCode } from './organizational-unit.error';

type PrismaUniqueConstraintError = {
  readonly code: 'P2002';
  readonly meta?: { readonly target?: unknown };
};

/**
 * W2.58 (`BA-organizational-units-04`): the DN identity is enforced by the
 * database through the expression index
 * `OrganizationalUnit_distinguishedName_lower_key`. Prisma reports that
 * violation either as the index name or as the listed columns, and it may hand
 * the target over as one string instead of an array, so both shapes are read
 * here instead of assuming the field list.
 */
const distinguishedNameTargetMarkers = [
  'distinguishedname',
  'distinguishedname_lower_key',
] as const;

export function throwIfUniqueConstraintViolated(error: unknown): void {
  if (!isPrismaUniqueConstraintError(error)) {
    return;
  }
  const target = readTarget(error.meta?.target);
  const isOuPath = target.some((entry) => entry.toLowerCase() === 'oupath');
  const isDistinguishedName = target.some((entry) =>
    distinguishedNameTargetMarkers.some((marker) => entry.toLowerCase().includes(marker)),
  );
  const code: OrganizationalUnitErrorCode =
    isOuPath && !isDistinguishedName
      ? 'DUPLICATE_OU_PATH'
      : 'DUPLICATE_DISTINGUISHED_NAME';
  throw new OrganizationalUnitError(code);
}

function readTarget(target: unknown): readonly string[] {
  if (typeof target === 'string') {
    return [target];
  }
  if (!Array.isArray(target)) {
    return [];
  }
  return target.filter((entry): entry is string => typeof entry === 'string');
}

function isPrismaUniqueConstraintError(
  error: unknown,
): error is PrismaUniqueConstraintError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'P2002'
  );
}
