import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { executeConfigRollback } from './execute-config-rollback';

/*
 * W3.27 (`BA-config-versioning-04`), fourth defect - found by E2E `09-config-ops`
 * once the activation 500s were gone and the flow reached its last step.
 *
 * `executeConfigRollback` creates the new version row and then activates it
 * through `persistActivatedConfigVersion`. Since W3.27 that function re-reads the
 * candidate **under the activation lock** and calls
 * `assertConfigVersionReadyForActivation`, so a row born as `DRAFT` can never be
 * activated by its own creator: the endpoint answered
 * `CONFIG_VALIDATION_FAILED` on every rollback.
 *
 * The row is now created `VALIDATED`, which is what it is - the rollback snapshot
 * is checked by `assertConfigActivationAllowed` before the row exists. This spec
 * pins both halves: the status handed to the repository, and the fact that the
 * activation stays the only writer of `ACTIVE`.
 */

jest.mock('./collect-config-snapshot', () => ({
  collectConfigSnapshot: jest.fn(async () => createConfigSnapshotFixture()),
}));

jest.mock('./build-rollback-snapshot', () => ({
  buildRollbackSnapshot: jest.fn(() => createConfigSnapshotFixture({ rollbackOfVersion: 5 })),
}));

jest.mock('./config-versioning-access', () => ({
  requireConfigVersionRecord: jest.fn(),
  resolveRollbackTarget: jest.fn(),
  assertConfigActivationAllowed: jest.fn(),
}));

jest.mock('./persist-activated-config-version', () => ({
  persistActivatedConfigVersion: jest.fn(async () => undefined),
}));

jest.mock('../settings/invalidate-configuration-caches', () => ({
  invalidateConfigurationCachesAfter: jest.fn(async (work: Promise<unknown>) => work),
}));

const { requireConfigVersionRecord, resolveRollbackTarget } = jest.requireMock(
  './config-versioning-access',
) as {
  requireConfigVersionRecord: jest.Mock;
  resolveRollbackTarget: jest.Mock;
};
const { persistActivatedConfigVersion } = jest.requireMock(
  './persist-activated-config-version',
) as { persistActivatedConfigVersion: jest.Mock };

const timestamps = {
  createdAt: new Date('2026-12-03T18:00:00.000Z'),
  updatedAt: new Date('2026-12-03T18:00:00.000Z'),
  activatedAt: new Date('2026-12-03T18:00:00.000Z'),
};

const activeVersion = {
  id: 'version-active',
  version: 6,
  status: 'ACTIVE',
  snapshot: createConfigSnapshotFixture(),
  releaseNotes: null,
  createdByUserId: 'user-1',
  importMeta: null,
  ...timestamps,
};

function createRepositoryDouble() {
  const created = {
    id: 'version-rollback',
    version: 7,
    status: 'VALIDATED',
    snapshot: createConfigSnapshotFixture(),
    releaseNotes: null,
    createdByUserId: 'user-1',
    importMeta: null,
    ...timestamps,
  };
  return {
    create: jest.fn(async (_input: Record<string, unknown>) => created),
    nextVersionNumber: jest.fn(async () => 7),
    updateStatus: jest.fn(async () => created),
  };
}

describe('executeConfigRollback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireConfigVersionRecord
      .mockResolvedValueOnce(activeVersion)
      .mockResolvedValue({ ...activeVersion, id: 'version-rollback', status: 'ACTIVE' });
    resolveRollbackTarget.mockResolvedValue({
      id: 'version-target',
      version: 5,
      snapshot: createConfigSnapshotFixture(),
    });
  });

  it('creates the rollback version ready for activation, not as a DRAFT it cannot activate', async () => {
    const repository = createRepositoryDouble();

    await executeConfigRollback({
      prisma: { $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) => callback({})) } as never,
      repository: repository as never,
      registry: {} as never,
      settingsService: {} as never,
      configuration: {
        enabled: true,
        allowRollback: true,
        blockActivationOnError: true,
        scopes: ['settings', 'routing', 'sla', 'catalog', 'templates'],
      } as never,
      id: 'version-active',
      reason: 'E2E rollback',
      actorUserId: 'user-1',
    });

    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(repository.create.mock.calls[0]?.[0]).toMatchObject({ status: 'VALIDATED' });
    expect(persistActivatedConfigVersion).toHaveBeenCalledTimes(1);
    expect(persistActivatedConfigVersion.mock.calls[0]?.[1]).toMatchObject({
      candidateId: 'version-rollback',
      previousStatus: 'ROLLED_BACK',
      auditAction: 'config_version.rollback',
    });
  });

  it('refuses a version that is not the active one', async () => {
    const repository = createRepositoryDouble();
    requireConfigVersionRecord.mockReset();
    requireConfigVersionRecord.mockResolvedValue({ ...activeVersion, status: 'VALIDATED' });

    await expect(
      executeConfigRollback({
        prisma: {} as never,
        repository: repository as never,
        registry: {} as never,
        settingsService: {} as never,
        configuration: { enabled: true, allowRollback: true, scopes: [] } as never,
        id: 'version-active',
        reason: 'E2E rollback',
        actorUserId: 'user-1',
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_VERSION_NOT_FOUND' });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('refuses when rollback is disabled', async () => {
    const repository = createRepositoryDouble();

    await expect(
      executeConfigRollback({
        prisma: {} as never,
        repository: repository as never,
        registry: {} as never,
        settingsService: {} as never,
        configuration: { enabled: true, allowRollback: false } as never,
        id: 'version-active',
        reason: 'E2E rollback',
        actorUserId: 'user-1',
      }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_DISABLED' });
  });
});
