import { StepUpPurposeError, StepUpPurposeService } from './step-up-purpose.service';

/*
  W2.48 (`BA-security-04`): the capability is issued **after** the authorization check. The
  controller calls this service before a challenge exists, so an unknown purpose or a subject
  without the action's role never gets a marker namespace of its own.
 */
function world(user: { id: string; isActive: boolean; roleKeys: string[] } | null) {
  const findById = jest.fn(async () => user);
  const service = new StepUpPurposeService({ findById } as never);
  return { service, findById };
}

const superAdmin = { id: 'user-1', isActive: true, roleKeys: ['SUPER_ADMIN'] };
const admin = { id: 'user-2', isActive: true, roleKeys: ['ADMIN'] };
const localSuperAdmin = { ...superAdmin, isLocalOnly: true };

describe('StepUpPurposeService', () => {
  it('accepts the registered purposes the caller is entitled to', async () => {
    const { service } = world(superAdmin);
    await expect(service.resolveForSubject('user-1', 'bulk-password-reset')).resolves.toBe('bulk-password-reset');
    await expect(service.resolveForSubject('user-1', 'rate-limits-change')).resolves.toBe('rate-limits-change');
    await expect(service.resolveForSubject('user-1', 'identity-confirmation')).resolves.toBe('identity-confirmation');
  });

  it('defaults to the generic identity confirmation when the body omits the purpose', async () => {
    const { service, findById } = world(admin);
    await expect(service.resolveForSubject('user-2', undefined)).resolves.toBe('identity-confirmation');
    // The generic purpose needs no role lookup at all.
    expect(findById).not.toHaveBeenCalled();
  });

  it('refuses an unregistered purpose before looking at roles', async () => {
    const { service, findById } = world(superAdmin);
    await expect(service.resolveForSubject('user-1', 'bulk-password-reset-typo')).rejects.toMatchObject({
      code: 'STEP_UP_PURPOSE_UNKNOWN',
    });
    await expect(service.resolveForSubject('user-1', '../../admin')).rejects.toBeInstanceOf(StepUpPurposeError);
    expect(findById).not.toHaveBeenCalled();
  });

  it('refuses a privileged purpose to a subject without the action role', async () => {
    const { service } = world(admin);
    await expect(service.resolveForSubject('user-2', 'bulk-password-reset')).rejects.toMatchObject({
      code: 'STEP_UP_PURPOSE_FORBIDDEN',
    });
    await expect(service.resolveForSubject('user-2', 'rate-limits-change')).rejects.toMatchObject({
      code: 'STEP_UP_PURPOSE_FORBIDDEN',
    });
  });

  it('only mints support-bundle proofs for a local SuperAdmin', async () => {
    const local = world(localSuperAdmin);
    await expect(
      local.service.resolveForSubject(
        localSuperAdmin.id,
        'support-bundle-export-request',
      ),
    ).resolves.toBe('support-bundle-export-request');
    await expect(
      local.service.resolveForSubject(
        localSuperAdmin.id,
        'support-bundle-export-approval',
      ),
    ).resolves.toBe('support-bundle-export-approval');
    await expect(
      local.service.resolveForSubject(
        localSuperAdmin.id,
        'support-bundle-export-download',
      ),
    ).resolves.toBe('support-bundle-export-download');

    const federated = world(superAdmin);
    await expect(
      federated.service.resolveForSubject(
        superAdmin.id,
        'support-bundle-export-request',
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_PURPOSE_FORBIDDEN' });
  });

  it('refuses a missing or deactivated subject instead of minting anything', async () => {
    await expect(world(null).service.resolveForSubject('ghost', 'rate-limits-change')).rejects.toMatchObject({
      code: 'STEP_UP_PURPOSE_FORBIDDEN',
    });
    const inactive = world({ ...superAdmin, isActive: false });
    await expect(
      inactive.service.resolveForSubject('user-1', 'bulk-password-reset'),
    ).rejects.toMatchObject({ code: 'STEP_UP_PURPOSE_FORBIDDEN' });
  });
});
