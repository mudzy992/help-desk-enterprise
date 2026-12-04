import { UnauthorizedException } from '@nestjs/common';
import { ConfigPackageService } from './config-package.service';
import { createConfigSnapshotFixture } from '../create-config-snapshot-fixture';
import { stepUpPurposes } from '../../security/step-up-purposes';

/*
 * W3.31 (`BA-config-versioning-07`): an export used to be a `settings.write` GET.
 *
 * A package carries every non-secret private setting of this installation, and on
 * request the environment-bound ones too — SMTP hosts, authentication endpoints,
 * integration URLs. Anyone who could edit settings could take a copy of the running
 * configuration out of the building, with no fresh proof of identity and no record of
 * how they proved it. These tests pin the two rules that now stand in front of it.
 */
jest.mock('./build-portable-config', () => ({
  buildPortableConfig: jest.fn(() => ({ settings: { 'private.ticket.unroutedQueue.enabled': false } })),
  PortableConfigBuildError: class PortableConfigBuildError extends Error {},
}));
jest.mock('./load-config-reference-index', () => ({
  loadConfigReferenceIndex: jest.fn(async () => ({})),
}));
jest.mock('../record-config-version-audit', () => ({
  recordConfigVersionAudit: jest.fn(async () => undefined),
}));

import { recordConfigVersionAudit } from '../record-config-version-audit';

const snapshot = createConfigSnapshotFixture();

function buildService(
  assertConfirmed: jest.Mock,
): ConfigPackageService {
  const repository = {
    findById: jest.fn(async () => ({ id: 'version-7', version: 7, snapshot })),
  };
  const settingsService = {
    getSetting: jest.fn(async () => ''),
    getPrivateSettings: jest.fn(async () => ({})),
  };
  const configurationLoader = { load: jest.fn(async () => ({ enabled: true })) };
  return new ConfigPackageService(
    {} as never,
    repository as never,
    settingsService as never,
    {} as never,
    configurationLoader as never,
    { assertConfirmed } as never,
  );
}

const transport = { code: '123456', sessionId: 'session-1' };

describe('config package export requires an identity proof (W3.31)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('asks for a step-up with its own purpose before building anything', async () => {
    const assertConfirmed = jest.fn(async () => 'totp');
    const service = buildService(assertConfirmed);

    await service.exportPackage('version-7', { includeEnvironmentBound: false }, 'user-1', transport);

    expect(assertConfirmed).toHaveBeenCalledWith({
      caller: { subjectId: 'user-1', sessionId: 'session-1' },
      purpose: stepUpPurposes.configExport,
      code: '123456',
      // The environment-neutral package is available to any settings writer who
      // proves who they are; the environment-bound variant is not (next test).
      requireLocalSuperAdmin: false,
    });
  });

  it('demands a local SUPER_ADMIN for the environment-bound variant', async () => {
    const assertConfirmed = jest.fn(async () => 'passkey');
    const service = buildService(assertConfirmed);

    await service.exportPackage('version-7', { includeEnvironmentBound: true }, 'user-1', { sessionId: 'session-1' });

    expect(assertConfirmed).toHaveBeenCalledWith(
      expect.objectContaining({ requireLocalSuperAdmin: true, code: undefined }),
    );
  });

  it('records the method that proved the identity next to the checksum', async () => {
    const service = buildService(jest.fn(async () => 'passkey'));

    await service.exportPackage('version-7', { includeEnvironmentBound: true }, 'user-1', transport);

    expect(recordConfigVersionAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'config_version.export',
        metadata: expect.objectContaining({
          version: 7,
          includesEnvironmentBound: true,
          stepUp: 'passkey',
        }),
      }),
    );
  });

  it('exports nothing when the proof fails', async () => {
    const denial = new UnauthorizedException({ code: 'IDENTITY_CONFIRMATION_FAILED' });
    const service = buildService(jest.fn(async () => { throw denial; }));

    await expect(
      service.exportPackage('version-7', { includeEnvironmentBound: false }, 'user-1', transport),
    ).rejects.toBe(denial);
    expect(recordConfigVersionAudit).not.toHaveBeenCalled();
  });

  it('refuses a caller with no subject at all', async () => {
    const assertConfirmed = jest.fn();
    const service = buildService(assertConfirmed);

    await expect(
      service.exportPackage('version-7', { includeEnvironmentBound: false }, null, {}),
    ).rejects.toMatchObject({ response: { code: 'IDENTITY_CONFIRMATION_REQUIRED' } });
    // Nothing to confirm: the policy is never even consulted.
    expect(assertConfirmed).not.toHaveBeenCalled();
  });
});
