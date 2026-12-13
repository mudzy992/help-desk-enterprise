import { applyConfigSnapshot } from './apply-config-snapshot';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import type { ConfigVersioningConfiguration } from './config-versioning.types';
import { persistActivatedConfigVersion } from './persist-activated-config-version';
import {
  computeConfigSnapshotIntegrity,
  readConfigSnapshotIntegrityState,
  readVerifiedConfigSnapshot,
} from './config-snapshot-integrity';
import type { ConfigApplyDomain } from './config-apply-contract';
import type { ConfigSnapshot } from './config-versioning.types';

/*
 * W3.27 (`BA-config-versioning-04`), third defect — found on the deployed stack,
 * not in a test.
 *
 * The production activation answered `500 unhandled_http_exception` with
 *
 *   ChangeLogError: config_version: update has an empty snapshot
 *   code=DIFF_CONTRADICTS_ACTION
 *
 * because this function recorded the version update with `before: {}`. The
 * change-log recorder refuses an `update` that has no state on one of its sides,
 * and it is right to: an update describes a row that existed before. Unit tests
 * did not see it because nothing in this module's suite ran the recorder at all —
 * every activation test stopped before the change-log write, and the CI
 * integration spec drives the lock and the compare-and-set directly.
 *
 * These tests run the real `recordConfigVersionChange` (no mock), so the
 * invariant itself is the assertion: the shape production uses has a `before`
 * that the recorder accepts, and the diff it stores is the snapshot
 * materialisation. A stale compare-and-set must still write nothing at all.
 */

jest.mock('./apply-config-snapshot', () => ({
  applyConfigSnapshot: jest.fn(async (_transaction, snapshot: ConfigSnapshot) => ({
    ...snapshot,
    settings: { 'private.ticket.unroutedQueue.enabled': false },
  })),
}));

type ChangeLogRow = { data: Record<string, unknown> };
type AuditRow = { data: { action: string; metadata: Record<string, unknown> } };

function createTransactionDouble(input: {
  readonly status: string;
  readonly previousActiveId?: string;
  readonly promoteCount?: number;
  readonly shadowResult?: unknown;
}) {
  const changeLogRows: ChangeLogRow[] = [];
  const auditRows: AuditRow[] = [];
  const updates: Record<string, unknown>[] = [];
  const updateManyCalls: Record<string, unknown>[] = [];
  const transaction = {
    configVersion: {
      findUnique: jest.fn(async () => ({
        id: 'version-candidate',
        version: 7,
        status: input.status,
        shadowResult: input.shadowResult ?? null,
      })),
      findFirst: jest.fn(async () =>
        input.previousActiveId === undefined
          ? null
          : { id: input.previousActiveId, version: 6 },
      ),
      update: jest.fn(async (args: Record<string, unknown>) => {
        updates.push(args);
        return {};
      }),
      updateMany: jest.fn(async (args: Record<string, unknown>) => {
        updateManyCalls.push(args);
        return { count: input.promoteCount ?? 1 };
      }),
    },
    changeLog: {
      findFirst: async () => null,
      create: jest.fn(async (row: ChangeLogRow) => {
        changeLogRows.push(row);
        return row;
      }),
    },
    // The audit recorder is **not** mocked: `prepareAuditEntry` keeps a versioned
    // allowlist per action, and a field this function sends but the registry does
    // not allow rolls the whole activation back with a plain `Error` - the 500 that
    // reached the deployed stack. These doubles are enough for the real writer.
    $executeRaw: jest.fn(async () => 1),
    // The activation and version-number locks go through `$queryRaw` (W3.27/W3.32).
    $queryRaw: jest.fn(async () => [{ lock: '' }]),
    // W3.69 (`BA-config-versioning-17`): the configuration revision this apply commits.
    configRevision: {
      upsert: jest.fn(async () => ({ revision: 8n })),
      findUnique: jest.fn(async () => ({ revision: 8n })),
    },
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async (row: AuditRow) => {
        auditRows.push(row);
        return {};
      }),
    },
  };
  return { transaction, changeLogRows, auditRows, updates, updateManyCalls };
}

const snapshot = createConfigSnapshotFixture();

async function activate(
  double: ReturnType<typeof createTransactionDouble>,
  extra: {
    readonly requireAcceptedShadow?: boolean;
    readonly shadowConfiguration?: ConfigVersioningConfiguration;
    readonly domains?: readonly ConfigApplyDomain[];
    readonly cacheInvalidation?: { schedule: jest.Mock };
  } = {},
): Promise<{ id: string; version: number; configurationRevision: number }> {
  return persistActivatedConfigVersion(double.transaction as never, {
    candidateId: 'version-candidate',
    snapshot,
    previousStatus: 'VALIDATED',
    reason: 'E2E activate through UI',
    actorUserId: 'user-1',
    auditAction: 'config_version.activate',
    registry: {} as never,
    domains: ['settings', 'routing', 'sla', 'catalog', 'templates'],
    ...extra,
  });
}

function shadowConfiguration(
  overrides: Partial<ConfigVersioningConfiguration> = {},
): ConfigVersioningConfiguration {
  return {
    enabled: true,
    allowRollback: true,
    validationEnabled: true,
    blockActivationOnError: true,
    shadowModeEnabled: true,
    shadowRequireAcceptedRun: false,
    shadowMaxMismatchRatio: 0.1,
    shadowMinCoverageRatio: 0,
    scopes: ['settings'],
    ...overrides,
  };
}

describe('persistActivatedConfigVersion', () => {
  it('records the activation change with a real before state instead of an empty one', async () => {
    const double = createTransactionDouble({
      status: 'SHADOW',
      previousActiveId: 'version-previous',
    });

    await expect(activate(double)).resolves.toMatchObject({ configurationRevision: 8 });

    expect(double.changeLogRows).toHaveLength(1);
    const diff = double.changeLogRows[0]?.data.diff as {
      action: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    };
    expect(diff.action).toBe('update');
    expect(Object.keys(diff.before).length).toBeGreaterThan(0);
    expect(Object.keys(diff.after).length).toBeGreaterThan(0);
    expect(diff.before).toEqual(snapshot);
  });

  it('writes an audit row whose metadata the audit policy allows', async () => {
    const double = createTransactionDouble({
      status: 'SHADOW',
      previousActiveId: 'version-previous',
    });
    await activate(double);

    expect(double.transaction.auditLog.create).toHaveBeenCalledTimes(1);
    const auditRow = double.transaction.auditLog.create.mock.calls[0]?.[0] as AuditRow;
    expect(auditRow.data.action).toBe('config_version.activate');
    expect(Object.keys(auditRow.data.metadata).sort()).toEqual([
      'configurationRevision',
      'previouslyActiveVersion',
      'reason',
      'rollbackOfVersion',
      'version',
    ]);
    // W3.69 (`BA-config-versioning-17`): the audit row and the invalidation the replicas
    // receive name the same committed generation.
    expect(auditRow.data.metadata.configurationRevision).toBe(8);
    expect(auditRow.data.metadata.previouslyActiveVersion).toBe(6);
  });

  it('demotes the previous ACTIVE version before it promotes the candidate', async () => {
    const double = createTransactionDouble({
      status: 'VALIDATED',
      previousActiveId: 'version-previous',
    });

    await activate(double);

    expect(double.updates[0]).toEqual({
      where: { id: 'version-previous' },
      data: { status: 'VALIDATED' },
    });
    expect(double.transaction.configVersion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'version-candidate', status: 'VALIDATED' },
        data: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
  });

  it('writes no change log row when the compare-and-set loses', async () => {
    const double = createTransactionDouble({
      status: 'SHADOW',
      promoteCount: 0,
    });

    const failure = await activate(double).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConfigVersioningError);
    expect(failure).toMatchObject({ code: configVersioningErrorCodes.stale });
    expect(double.changeLogRows).toHaveLength(0);
  });

  it('refuses a candidate that is already ACTIVE', async () => {
    const double = createTransactionDouble({ status: 'ACTIVE' });

    await expect(activate(double)).rejects.toMatchObject({
      code: configVersioningErrorCodes.alreadyActive,
    });
    expect(double.changeLogRows).toHaveLength(0);
  });

  it('records the break-glass evidence in the audit metadata (W3.30)', async () => {
    const double = createTransactionDouble({ status: 'VALIDATED' });
    await persistActivatedConfigVersion(double.transaction as never, {
      candidateId: 'version-candidate',
      snapshot,
      previousStatus: 'VALIDATED',
      reason: 'E2E break glass',
      actorUserId: 'user-1',
      auditAction: 'config_version.activate',
      registry: {} as never,
      domains: ['settings', 'routing', 'sla', 'catalog', 'templates'],
      validationBypass: { issueCount: 2, codes: ['ROUTING_UNCOVERED', 'SLA_TARGET_INVALID'] },
    });

    expect(double.auditRows).toHaveLength(1);
    expect(double.auditRows[0]?.data.metadata).toMatchObject({
      validationBypass: { issueCount: 2, codes: ['ROUTING_UNCOVERED', 'SLA_TARGET_INVALID'] },
    });
  });

  it('creates the candidate inside the transaction, after the lock (W3.32)', async () => {
    // `-10`: a rollback row created before the transaction survived a failed apply as
    // an orphan. The factory form makes the row part of the same unit of work.
    const double = createTransactionDouble({ status: 'VALIDATED' });
    const order: string[] = [];
    double.transaction.$queryRaw.mockImplementation(async () => {
      order.push('lock');
      return [{ lock: '' }];
    });
    const createCandidate = jest.fn(async () => {
      order.push('create');
      return { id: 'version-candidate', version: 7 };
    });

    await persistActivatedConfigVersion(double.transaction as never, {
      createCandidate,
      snapshot,
      previousStatus: 'ROLLED_BACK',
      reason: 'E2E rollback',
      actorUserId: 'user-1',
      auditAction: 'config_version.rollback',
      registry: {} as never,
      domains: ['settings', 'routing', 'sla', 'catalog', 'templates'],
    });

    expect(createCandidate).toHaveBeenCalledWith(double.transaction);
    // The lock is taken before the row exists: order is (activation, version-number).
    expect(order).toEqual(['lock', 'create']);
  });

  it('refuses an activation that neither names nor creates its candidate', async () => {
    const double = createTransactionDouble({ status: 'VALIDATED' });

    await expect(
      persistActivatedConfigVersion(double.transaction as never, {
        snapshot,
        previousStatus: 'VALIDATED',
        reason: 'E2E activate',
        actorUserId: 'user-1',
        auditAction: 'config_version.activate',
        registry: {} as never,
        domains: ['settings'],
      }),
    ).rejects.toThrow(/exactly one of candidateId or createCandidate/u);
  });

  it('promotes nothing when the apply wrote less than the snapshot carried (W3.33)', async () => {
    // The apply throws before parity; the activation must not have moved a single row.
    (applyConfigSnapshot as jest.Mock).mockRejectedValueOnce(
      new ConfigVersioningError(configVersioningErrorCodes.applyIncomplete, [
        {
          code: 'ROW_NOT_APPLIED_TEMPLATES',
          path: 'templates.playbooks.playbook-1',
          message: 'The snapshot carries this row, but the apply did not write it',
        },
      ]),
    );
    const double = createTransactionDouble({ status: 'VALIDATED', previousActiveId: 'version-previous' });

    await expect(activate(double)).rejects.toMatchObject({
      code: configVersioningErrorCodes.applyIncomplete,
      details: [expect.objectContaining({ path: 'templates.playbooks.playbook-1' })],
    });

    expect(double.transaction.configVersion.updateMany).not.toHaveBeenCalled();
    expect(double.transaction.configVersion.update).not.toHaveBeenCalled();
    expect(double.changeLogRows).toHaveLength(0);
    expect(double.auditRows).toHaveLength(0);
  });

  it('refuses an activation that carries no accepted shadow run when the gate is on (W3.64)', async () => {
    const double = createTransactionDouble({ status: 'VALIDATED', previousActiveId: 'version-previous' });

    await expect(
      activate(double, {
        requireAcceptedShadow: true,
        shadowConfiguration: shadowConfiguration({ shadowRequireAcceptedRun: true }),
      }),
    ).rejects.toMatchObject({
      code: configVersioningErrorCodes.shadowThresholdNotMet,
      context: expect.objectContaining({ reason: 'no-run' }),
    });
    expect(double.transaction.configVersion.updateMany).not.toHaveBeenCalled();
    expect(double.changeLogRows).toHaveLength(0);
  });

  it('refuses an activation whose shadow run was over the threshold', async () => {
    const double = createTransactionDouble({
      status: 'SHADOW',
      previousActiveId: 'version-previous',
      shadowResult: {
        accepted: false,
        reason: 'mismatch-ratio',
        sampleSize: 200,
        ticketsWithMismatch: 60,
        mismatchRatio: 0.3,
        maxMismatchRatio: 0.1,
        runAt: '2026-12-07T09:00:00.000Z',
      },
    });

    await expect(
      activate(double, {
        requireAcceptedShadow: true,
        shadowConfiguration: shadowConfiguration({ shadowRequireAcceptedRun: true }),
      }),
    ).rejects.toMatchObject({
      code: configVersioningErrorCodes.shadowThresholdNotMet,
      context: expect.objectContaining({ reason: 'mismatch-ratio', mismatchRatio: 0.3 }),
    });
    expect(double.transaction.configVersion.updateMany).not.toHaveBeenCalled();
  });

  it('promotes a shadowed version whose run was accepted', async () => {
    const double = createTransactionDouble({
      status: 'SHADOW',
      previousActiveId: 'version-previous',
      shadowResult: {
        accepted: true,
        reason: 'accepted',
        sampleSize: 200,
        ticketsWithMismatch: 4,
        mismatchRatio: 0.02,
        maxMismatchRatio: 0.1,
        runAt: '2026-12-07T09:00:00.000Z',
      },
    });

    await activate(double, {
      requireAcceptedShadow: true,
      shadowConfiguration: shadowConfiguration({ shadowRequireAcceptedRun: true }),
    });

    expect(double.transaction.configVersion.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not let a caller ask for the shadow gate without saying what the policy is', async () => {
    const double = createTransactionDouble({ status: 'VALIDATED' });

    await expect(
      activate(double, { requireAcceptedShadow: true }),
    ).rejects.toThrow(/needs shadowConfiguration/u);
  });

  /*
   * W3.69 (`BA-config-versioning-17`).
   *
   * Before this, an activation committed, this instance dropped its own caches in a
   * `finally`, and every other instance kept answering from a listing it had cached for
   * up to five seconds - and, for the settings it did not own, indefinitely. The
   * invalidation is now scheduled **inside the same transaction** as the configuration,
   * which is the only place where "the change is visible" and "the notice is owed" are
   * the same instant: a crash between them would leave an estate that changed silently.
   */
  it('schedules one durable invalidation inside the apply transaction', async () => {
    const double = createTransactionDouble({ status: 'VALIDATED' });
    const schedule = jest.fn(async () => ({ id: 'outbox-1' }));

    const result = await activate(double, { cacheInvalidation: { schedule } });

    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(
      double.transaction,
      expect.objectContaining({
        namespace: 'configuration.apply',
        key: 'applied',
        revision: result.configurationRevision,
      }),
    );
    expect(result.configurationRevision).toBe(8);
    // The notice is written before the version is reported as active, in the same
    // transaction object - not after it, from a `finally`.
    expect(double.transaction.configRevision.findUnique).toHaveBeenCalled();
  });

  it('sends no configuration content with the notice', async () => {
    // The outbox row and the Redis channel name a namespace, a key and a number. A
    // payload carrying settings would put restricted configuration into a delivery log
    // and into every subscriber's memory, and the receiver does not need it: its job is
    // "drop what you cached", which is the same for every domain.
    const double = createTransactionDouble({ status: 'VALIDATED' });
    const schedule = jest.fn(
      async (_transaction: unknown, _payload: Record<string, unknown>) => ({
        id: 'outbox-1',
      }),
    );

    await activate(double, { cacheInvalidation: { schedule } });

    const payload = schedule.mock.calls[0]?.[1] ?? {};
    expect(Object.keys(payload).sort()).toEqual(['key', 'namespace', 'revision']);
  });

  it('does not bump the revision a second time when the apply included settings', async () => {
    // `applySettingsSnapshot` (W3.25) already moved the counter for the settings it
    // wrote. A second bump would announce generation N+2 for one visible change and make
    // the audit number disagree with the value every replica compares.
    const double = createTransactionDouble({ status: 'VALIDATED' });

    await activate(double, {
      cacheInvalidation: { schedule: jest.fn(async () => ({ id: 'outbox-1' })) },
      domains: ['settings'],
    });

    expect(double.transaction.configRevision.upsert).not.toHaveBeenCalled();
  });

  it('bumps the revision for an apply that wrote no setting row', async () => {
    // Routing, SLA, catalog and templates live outside `AppSetting`. Without the bump the
    // counter still named the previous configuration and every instance would keep
    // answering "up to date" about an estate that just changed.
    const double = createTransactionDouble({ status: 'VALIDATED' });

    await activate(double, {
      cacheInvalidation: { schedule: jest.fn(async () => ({ id: 'outbox-1' })) },
      domains: ['routing'],
    });

    expect(double.transaction.configRevision.upsert).toHaveBeenCalledTimes(1);
  });

  it('completes the activation when no invalidation owner was wired', async () => {
    // The CLI, the scripts and the specs build the writer without a Nest container.
    // "Nobody can be told" must not turn a committed configuration into a failed apply -
    // the caches still expire on their own TTL.
    const double = createTransactionDouble({ status: 'VALIDATED' });

    await expect(activate(double)).resolves.toMatchObject({ configurationRevision: 8 });
  });
});

/*
  Daily CI run 47628140588 (2026-12-06): `09-config-ops` answered
  `409 CONFIG_SNAPSHOT_CORRUPTED` on the ACTIVE version — the version *this function*
  had promoted minutes earlier, with `expectedBytes === actualBytes` and two different
  hashes. The apply returns `applied` (candidate + catalog entity-set hash + template
  ids), the promotion stored it, and the fingerprint of the candidate stayed behind.
  `executeConfigShadow` verifies the ACTIVE row as its baseline, so a single activation
  whose apply materialised anything poisoned every later shadow until a human fixed the
  row. These tests pin the invariant on the write itself.
*/
describe('the promoted row keeps a fingerprint of what was stored (daily CI 47628140588)', () => {
  it('stores the hash of the applied snapshot, not the hash of the candidate', async () => {
    const double = createTransactionDouble({ status: 'SHADOW' });

    await activate(double);

    const applied = {
      ...snapshot,
      settings: { 'private.ticket.unroutedQueue.enabled': false },
    };
    const promotion = double.updateManyCalls.at(-1) as {
      data: { snapshot: unknown; snapshotHash?: string; snapshotBytes?: number };
    };
    expect(promotion).toBeDefined();
    expect(promotion.data.snapshot).toEqual(applied);
    expect(promotion.data.snapshotHash).toBe(computeConfigSnapshotIntegrity(applied).hash);
    expect(promotion.data.snapshotBytes).toBe(computeConfigSnapshotIntegrity(applied).bytes);
    // The candidate's own fingerprint is *not* what was written — that was the bug.
    expect(promotion.data.snapshotHash).not.toBe(computeConfigSnapshotIntegrity(snapshot).hash);
  });

  it('leaves a row the read path accepts, instead of one that answers 409 later', async () => {
    const double = createTransactionDouble({ status: 'SHADOW' });

    await activate(double);

    const promotion = double.updateManyCalls.at(-1) as {
      data: { snapshot: unknown; snapshotHash?: string; snapshotBytes?: number };
    };
    const stored = {
      version: 7,
      snapshot: promotion.data.snapshot,
      snapshotHash: promotion.data.snapshotHash ?? null,
      snapshotBytes: promotion.data.snapshotBytes ?? null,
    };
    expect(readConfigSnapshotIntegrityState(stored)).toBe('ok');
    expect(() => readVerifiedConfigSnapshot(stored)).not.toThrow();
  });
});
