import { ConflictException } from '@nestjs/common';
import {
  configVersioningErrorCodes,
  configVersioningErrorMessages,
} from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import {
  isSingleActiveViolation,
  mapActiveVersionConflict,
} from './map-active-version-conflict';
import { mapConfigVersioningError } from './map-config-versioning-error';

function uniqueViolation(target: unknown): Error {
  return Object.assign(
    new Error('Unique constraint failed on the fields: (`status`)'),
    { code: 'P2002', meta: { target } },
  );
}

describe('single ACTIVE invariant errors (W3.27)', () => {
  it('recognises the unique violation on the partial index, and only that one', () => {
    expect(isSingleActiveViolation(uniqueViolation('ConfigVersion_single_active'))).toBe(true);
    expect(
      isSingleActiveViolation(uniqueViolation(['status', 'ConfigVersion_single_active'])),
    ).toBe(true);
    expect(
      isSingleActiveViolation(
        Object.assign(
          new Error('duplicate key value violates unique constraint "ConfigVersion_single_active"'),
          { code: '23505' },
        ),
      ),
    ).toBe(true);

    expect(isSingleActiveViolation(uniqueViolation('ConfigVersion_version_key'))).toBe(false);
    expect(
      isSingleActiveViolation(Object.assign(new Error('x'), { code: 'P2003' })),
    ).toBe(false);
    expect(isSingleActiveViolation(new Error('plain'))).toBe(false);
    expect(isSingleActiveViolation(null)).toBe(false);
  });

  it('turns a second ACTIVE row into CONFIG_STALE instead of a 500', () => {
    const mapped = mapActiveVersionConflict(uniqueViolation('ConfigVersion_single_active'));
    expect(mapped).toBeInstanceOf(ConfigVersioningError);
    const error = mapped as ConfigVersioningError;
    expect(error.code).toBe(configVersioningErrorCodes.stale);
    expect(error.context).toMatchObject({ actualStatus: 'ACTIVE', retryable: true });
  });

  it('leaves every other error alone', () => {
    const other = uniqueViolation('ConfigVersion_version_key');
    expect(mapActiveVersionConflict(other)).toBe(other);
    const refusal = new ConfigVersioningError(configVersioningErrorCodes.alreadyActive);
    expect(mapActiveVersionConflict(refusal)).toBe(refusal);
  });

  it('maps the conflict to 409 with the code the screen keys on', () => {
    const mapped = mapConfigVersioningError(
      mapActiveVersionConflict(uniqueViolation('ConfigVersion_single_active')),
    );
    expect(mapped).toBeInstanceOf(ConflictException);
    expect(mapped.getStatus()).toBe(409);
    expect(mapped.getResponse()).toMatchObject({ code: 'CONFIG_STALE' });
  });

  it('maps an incomplete apply to 409 naming the rows, so nothing looks activated', () => {
    // W3.33 (`BA-config-versioning-11`).
    const mapped = mapConfigVersioningError(
      new ConfigVersioningError(configVersioningErrorCodes.applyIncomplete, [
        { code: 'ROW_NOT_APPLIED_TEMPLATES', path: 'templates.playbooks.playbook-1', message: 'missing' },
      ]),
    );

    expect(mapped.getStatus()).toBe(409);
    expect(mapped.getResponse()).toMatchObject({
      code: 'CONFIG_APPLY_INCOMPLETE',
      details: [{ path: 'templates.playbooks.playbook-1' }],
    });
  });

  it('has a message for every code, including this one', () => {
    for (const code of Object.values(configVersioningErrorCodes)) {
      expect(configVersioningErrorMessages[code]).toBeTruthy();
    }
  });
});
