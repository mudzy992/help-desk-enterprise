import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { executeConfigRollback } from './execute-config-rollback';

/*
 * Two findings meet here.
 *
 * W3.27 (`BA-config-versioning-04`), fourth defect - found by E2E `09-config-ops`:
 * the rollback row was born `DRAFT`, and `persistActivatedConfigVersion` re-reads the
 * candidate under the activation lock and refuses anything but `VALIDATED`/`SHADOW`,
 * so a rollback could never activate its own row.
 *
 * W3.32 (`BA-config-versioning-10`): the row was also created **before** the
 * transaction. A failed apply left it behind as an orphan `VALIDATED` version that
 * looked exactly like a rollback somebody had performed. It is now created inside the
 * activation transaction, after the activation lock, through `createCandidate`.
 *
 * This spec pins all three halves: the row is created inside the transaction
 * (`createConfigVersionRow` sees the transaction client), it is born `VALIDATED`, and
 * the activation stays the only writer of `ACTIVE`.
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

jest.mock('./create-config-version-row', () => ({
  createConfigVersionRow: jest.fn(async () => ({ id: 'version-rollback', version: 7 })),
}));

jest.mock('./persist-activated-config-version', () => ({
  // The real function locks, creates the candidate and promotes it; hereds only what
  // this spec is about: the candidate is created *inside* the transaction.
  persistActivatedConfigVersion: jest.fn(
    async (transaction: unknown, input: { createCandidate: (client: unknown) => Promise<{ id: string; version: number }> }) =>
      input.createCandidate(transaction),
  ),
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
const { createConfigVersionRow } = jest.requireMock('./create-config-version-row') as {
  createConfigVersionRow: jest.Mock;
};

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

  it('creates the rollback version inside the activation transaction, ready for activation', async () => {
    const repository = createRepositoryDouble();
    const transactionClient = { marker: 'activation-transaction' };

    await executeConfigRollback({
      prisma: {
        $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) =>
          callback(transactionClient)),
      } as never,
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

    // Created **inside** the transaction: no orphan row when the apply fails.
    expect(createConfigVersionRow).toHaveBeenCalledTimes(1);
    expect(createConfigVersionRow.mock.calls[0]?.[0]).toBe(transactionClient);
    expect(createConfigVersionRow.mock.calls[0]?.[1]).toMatchObject({
      status: 'VALIDATED',
      createdByUserId: 'user-1',
    });
    expect(persistActivatedConfigVersion).toHaveBeenCalledTimes(1);
    const activation = persistActivatedConfigVersion.mock.calls[0]?.[1];
    expect(activation).toMatchObject({
      previousStatus: 'ROLLED_BACK',
      auditAction: 'config_version.rollback',
    });
    // The candidate is named by the factory, not guessed before the transaction.
    expect(activation.createCandidate).toBeInstanceOf(Function);
    expect(activation.candidateId).toBeUndefined();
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
    expect(createConfigVersionRow).not.toHaveBeenCalled();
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
