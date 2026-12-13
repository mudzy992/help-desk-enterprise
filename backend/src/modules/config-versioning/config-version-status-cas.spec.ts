import { ConfigVersioningService } from './config-versioning.service';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import type { ConfigVersionStatus } from '../../generated/prisma/enums';

/*
 * W3.32 (`BA-config-versioning-09`): a status transition was `update({ where: { id } })`
 * — it wrote whatever the caller had decided on, whenever they decided it, and the
 * caller returned a row it believed it had produced. Two operators validating the
 * same draft both "succeeded", and the second answer described a state nobody wrote.
 *
 * The transition is now a compare-and-set, and the two ways it can lose have different
 * answers: the other writer did the same thing (idempotent success) or moved the row
 * somewhere else (409 CONFIG_STALE).
 */
const registry = createSettingsRegistry([]);
const configuration = {
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: true,
  shadowModeEnabled: true,
  shadowRequireAcceptedRun: false,
  shadowMaxMismatchRatio: 0.1,
  shadowMinCoverageRatio: 0,
  scopes: ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'],
};

/**
 * W3.92 (`BA-config-versioning-19`): the verdict is audited through the **real**
 * writer, so the action registry and the metadata allowlist are exercised here too -
 * a field the registry refuses fails this spec, not production.
 */
function prismaDouble() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    $executeRaw: jest.fn(async () => 1),
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rows.push(data);
        return data;
      }),
    },
  };
}

function serviceWith(input: {
  readonly status: ConfigVersionStatus;
  readonly transitioned: boolean;
  readonly statusAfter: ConfigVersionStatus;
  /** The snapshot the row carries; the fixture is valid by default. */
  readonly snapshot?: unknown;
}) {
  const transitionStatus = jest.fn(async () => input.transitioned);
  const reads = [input.status, input.statusAfter];
  const prisma = prismaDouble();
  const findById = jest.fn(async () => ({
    id: 'version-7',
    version: 7,
    status: reads.length > 1 ? reads.shift() : input.statusAfter,
    snapshot: input.snapshot ?? createConfigSnapshotFixture(),
  }));
  const service = new ConfigVersioningService(
    prisma as never,
    { findById, transitionStatus } as never,
    {} as never,
    registry,
    { load: jest.fn(async () => configuration) } as never,
  );
  return { service, transitionStatus, findById, auditRows: prisma.rows };
}

describe('config version status transitions (W3.32)', () => {
  it('promotes a clean draft with a compare-and-set, not a blind update', async () => {
    const { service, transitionStatus } = serviceWith({
      status: 'DRAFT',
      transitioned: true,
      statusAfter: 'VALIDATED',
    });

    const result = await service.validate('version-7');

    expect(result.valid).toBe(true);
    expect(transitionStatus).toHaveBeenCalledWith('version-7', ['DRAFT'], 'VALIDATED');
  });

  it('is idempotent when the other writer did the same thing', async () => {
    const { service } = serviceWith({
      status: 'DRAFT',
      transitioned: false,
      // Somebody else promoted it in the meantime: the caller asked for exactly this.
      statusAfter: 'VALIDATED',
    });

    await expect(service.validate('version-7')).resolves.toMatchObject({ valid: true });
  });

  it('answers CONFIG_STALE when the row moved somewhere else', async () => {
    const { service } = serviceWith({
      status: 'DRAFT',
      transitioned: false,
      statusAfter: 'ACTIVE',
    });

    await expect(service.validate('version-7')).rejects.toMatchObject({
      code: 'CONFIG_STALE',
    });
  });

  it('records the verdict and its author (W3.92)', async () => {
    const { service, auditRows } = serviceWith({
      status: 'DRAFT',
      transitioned: true,
      statusAfter: 'VALIDATED',
    });

    await service.validate('version-7', 'user-42');

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'config_version.validate',
      entityType: 'config_version',
      entityId: 'version-7',
      actorUserId: 'user-42',
      metadata: { version: 7, status: 'VALIDATED', valid: true, issueCount: 0 },
    });
  });

  it('records a failed verdict instead of staying silent about it (W3.92)', async () => {
    const { service, auditRows } = serviceWith({
      status: 'DRAFT',
      transitioned: false,
      statusAfter: 'DRAFT',
      // A routing scope that requires coverage with no rules: the verdict is a `no`,
      // and a `no` is exactly the verdict an auditor needs to see recorded.
      snapshot: createConfigSnapshotFixture({
        routing: {
          configuration: {
            unroutedQueueEnabled: false,
            unroutedQueueOwnerRole: 'SUPER_ADMIN',
            requireCoverage: true,
          },
          rules: [],
        },
      }),
    });

    const result = await service.validate('version-7', 'user-42');

    expect(result.valid).toBe(false);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      metadata: expect.objectContaining({ valid: false, issueCount: result.errors.length }),
    });
    expect((auditRows[0]!.metadata as { codes: string[] }).codes.length).toBeGreaterThan(0);
  });

  it('does not touch the status of a version that already left DRAFT', async () => {
    const { service, transitionStatus } = serviceWith({
      status: 'VALIDATED',
      transitioned: true,
      statusAfter: 'VALIDATED',
    });

    await service.validate('version-7');

    expect(transitionStatus).not.toHaveBeenCalled();
  });
});
