import { OrganizationalUnitError } from './organizational-unit.error';
import { throwIfUniqueConstraintViolated } from './throw-if-unique-constraint-violated';

const uniqueViolation = (target: unknown) => ({ code: 'P2002', meta: { target } });

const codeOf = (run: () => void): string | null => {
  try {
    run();
    return null;
  } catch (error: unknown) {
    if (error instanceof OrganizationalUnitError) {
      return error.code;
    }
    throw error;
  }
};

/**
 * W2.58 (`BA-organizational-units-04`): the DN identity is enforced by the
 * database (expression index `OrganizationalUnit_distinguishedName_lower_key`),
 * so the shape of `P2002.meta.target` decides which domain error the caller sees.
 * Prisma hands the target over either as the index name or as the column list,
 * and as one string instead of an array — all four shapes are pinned here,
 * because a wrong branch turns a 409 into a 500 or into a misleading message.
 */
describe('throwIfUniqueConstraintViolated', () => {
  it('maps the DN expression index to the DN domain error', () => {
    expect(
      codeOf(() =>
        throwIfUniqueConstraintViolated(
          uniqueViolation(['OrganizationalUnit_distinguishedName_lower_key']),
        ),
      ),
    ).toBe('DUPLICATE_DISTINGUISHED_NAME');
  });

  it('maps the plain DN column to the DN domain error', () => {
    expect(
      codeOf(() => throwIfUniqueConstraintViolated(uniqueViolation(['distinguishedName']))),
    ).toBe('DUPLICATE_DISTINGUISHED_NAME');
  });

  it('maps the path column to the path domain error', () => {
    expect(
      codeOf(() => throwIfUniqueConstraintViolated(uniqueViolation(['ouPath']))),
    ).toBe('DUPLICATE_OU_PATH');
  });

  it('reads a target that Prisma hands over as a single string', () => {
    expect(
      codeOf(() =>
        throwIfUniqueConstraintViolated(
          uniqueViolation('OrganizationalUnit_distinguishedName_lower_key'),
        ),
      ),
    ).toBe('DUPLICATE_DISTINGUISHED_NAME');
    expect(codeOf(() => throwIfUniqueConstraintViolated(uniqueViolation('ouPath')))).toBe(
      'DUPLICATE_OU_PATH',
    );
  });

  it('prefers the DN identity when both columns are named', () => {
    expect(
      codeOf(() => throwIfUniqueConstraintViolated(uniqueViolation(['ouPath', 'distinguishedName']))),
    ).toBe('DUPLICATE_DISTINGUISHED_NAME');
  });

  it('stays fail-closed for an unnamed or missing target', () => {
    // An index Prisma cannot name is still a conflict; guessing "path" would send
    // the operator to the wrong field, so the DN identity is the default.
    expect(codeOf(() => throwIfUniqueConstraintViolated({ code: 'P2002' }))).toBe(
      'DUPLICATE_DISTINGUISHED_NAME',
    );
    expect(codeOf(() => throwIfUniqueConstraintViolated(uniqueViolation([])))).toBe(
      'DUPLICATE_DISTINGUISHED_NAME',
    );
  });

  it('ignores errors that are not a unique violation', () => {
    expect(codeOf(() => throwIfUniqueConstraintViolated(new Error('boom')))).toBeNull();
    expect(codeOf(() => throwIfUniqueConstraintViolated({ code: 'P2025' }))).toBeNull();
    expect(codeOf(() => throwIfUniqueConstraintViolated(null))).toBeNull();
  });
});
