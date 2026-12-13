import { configVersioningErrorCodes } from './config-versioning.constants';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { executeConfigShadow } from './execute-config-shadow';
import type { ConfigVersioningConfiguration } from './config-versioning.types';

/*
 * W3.64 (`BA-config-versioning-12`): the endpoint used to compute and forget. This
 * spec pins the three things a run now is - a verdict, a row, and an audit entry -
 * and the states it refuses to run in.
 */

jest.mock('./collect-config-snapshot', () => ({
  collectConfigSnapshot: jest.fn(async () => createConfigSnapshotFixture()),
}));

const snapshot = createConfigSnapshotFixture();

function configuration(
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
    scopes: ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'],
    ...overrides,
  };
}

function createDouble(options: {
  readonly status?: string;
  readonly activeSnapshot?: unknown;
  readonly updateCount?: number;
} = {}) {
  const updates: Record<string, unknown>[] = [];
  const audits: Record<string, unknown>[] = [];
  const transaction = {
    $executeRaw: jest.fn(async () => 1),
    configVersion: {
      updateMany: jest.fn(async (args: Record<string, unknown>) => {
        updates.push(args);
        return { count: options.updateCount ?? 1 };
      }),
    },
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async (row: Record<string, unknown>) => {
        audits.push(row);
        return {};
      }),
    },
  };
  const repository = {
    findById: jest.fn(async () => ({
      id: 'version-7',
      version: 7,
      status: options.status ?? 'VALIDATED',
      snapshot,
      releaseNotes: null,
      createdByUserId: 'user-1',
      activatedAt: null,
      createdAt: new Date('2026-12-07T08:00:00.000Z'),
      updatedAt: new Date('2026-12-07T08:00:00.000Z'),
    })),
    findActive: jest.fn(async () =>
      options.activeSnapshot === null
        ? null
        : {
            id: 'version-6',
            version: 6,
            status: 'ACTIVE',
            snapshot: options.activeSnapshot ?? snapshot,
          },
    ),
  };
  const prisma = {
    ticket: {
      findMany: jest.fn(async () => [
        { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'HIGH' },
        { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'LOW' },
      ]),
    },
    $transaction: jest.fn(async (operation: (tx: unknown) => Promise<unknown>) =>
      operation(transaction),
    ),
  };
  return { prisma, repository, transaction, updates, audits };
}

async function shadow(
  double: ReturnType<typeof createDouble>,
  overrides: Partial<ConfigVersioningConfiguration> = {},
  actorUserId: string | null = 'user-1',
) {
  return executeConfigShadow({
    prisma: double.prisma as never,
    repository: double.repository as never,
    settingsService: {} as never,
    configuration: configuration(overrides),
    id: 'version-7',
    actorUserId,
  });
}

describe('executeConfigShadow (BA-config-versioning-12)', () => {
  it('records the verdict, the actor and the threshold on the version, and audits it', async () => {
    const double = createDouble();

    const result = await shadow(double);

    expect(result).toMatchObject({
      sampleSize: 2,
      routingGroupMismatches: 0,
      slaRuleMismatches: 0,
      ticketsWithMismatch: 0,
      mismatchRatio: 0,
      maxMismatchRatio: 0.1,
      policyVersion: 2,
      accepted: true,
      reason: 'accepted',
      actorUserId: 'user-1',
    });
    expect(double.updates[0]).toMatchObject({
      where: { id: 'version-7', status: { in: ['DRAFT', 'VALIDATED', 'SHADOW'] } },
      data: { status: 'SHADOW', shadowedByUserId: 'user-1' },
    });
    expect(double.audits[0]).toMatchObject({
      data: { action: 'config_version.shadow', entityId: 'version-7', actorUserId: 'user-1' },
    });
  });

  it('refuses a version whose decision has already been taken', async () => {
    const double = createDouble({ status: 'ACTIVE' });

    await expect(shadow(double)).rejects.toMatchObject({
      code: configVersioningErrorCodes.shadowNotReady,
    });
    expect(double.updates).toHaveLength(0);
  });

  it('refuses to run at all when shadow mode is switched off', async () => {
    const double = createDouble();

    await expect(shadow(double, { shadowModeEnabled: false })).rejects.toMatchObject({
      code: configVersioningErrorCodes.shadowDisabled,
    });
    expect(double.prisma.ticket.findMany).not.toHaveBeenCalled();
  });

  it('judges the run against the configured threshold, not a constant', async () => {
    const double = createDouble();

    const strict = await shadow(double, { shadowMaxMismatchRatio: 0 });

    expect(strict.maxMismatchRatio).toBe(0);
    expect(strict.accepted).toBe(true);
  });

  it('surfaces the stale state instead of reporting a run it did not record', async () => {
    const double = createDouble({ updateCount: 0 });

    await expect(shadow(double)).rejects.toMatchObject({
      code: configVersioningErrorCodes.stale,
    });
  });

  // W3.91 (`BA-config-versioning-18`): the run reads a window and judges a stratified
  // sample of it, so a scarce combination is not drowned by a busy one - and the
  // coverage it achieved is part of the evidence.
  it('samples the window by stratum instead of taking the newest rows', async () => {
    const double = createDouble();
    const busy = { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'HIGH' };
    double.prisma.ticket.findMany = jest.fn(async () => [
      ...Array.from({ length: 250 }, () => ({ ...busy })),
      { originUnitId: 'ou-branch', serviceId: 'service-vpn', priority: 'LOW' },
    ]);

    const result = await shadow(double);

    expect(double.prisma.ticket.findMany).toHaveBeenCalledWith({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 400,
      select: { originUnitId: true, serviceId: true, priority: true },
    });
    expect(result.sampleSize).toBe(200);
    expect(result.coverage.windowSize).toBe(251);
    expect(result.coverage.strata).toBe(2);
    // Both combinations were reached, even though one of them appeared once.
    expect(result.coverage.coveredStrata).toBe(2);
    expect(result.coverage.dimensions.service).toEqual({ strata: 1, covered: 1, ratio: 1 });
    expect(result.coverage.dimensions.originUnit).toEqual({ strata: 2, covered: 2, ratio: 1 });
  });

  it('records low coverage and refuses the run when the threshold cannot be met', async () => {
    const double = createDouble();
    // 250 tickets, every one of them a different combination: a 200-ticket sample can
    // reach at most 200 of the 250 strata, so the run *must* fail a 0.9 threshold.
    double.prisma.ticket.findMany = jest.fn(async () =>
      Array.from({ length: 250 }, (_, index) => ({
        originUnitId: 'ou-root',
        serviceId: `service-${index}`,
        priority: 'HIGH',
      })),
    );

    const result = await shadow(double, { shadowMinCoverageRatio: 0.9 });

    expect(result.coverage.strata).toBe(250);
    expect(result.coverage.coveredStrata).toBe(200);
    expect(result.coverage.ratio).toBe(0.8);
    expect(result.minCoverageRatio).toBe(0.9);
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('coverage');
    // The run is still recorded and the version still moves: "we could not prove it"
    // is evidence, and the activation gate is what refuses the promotion.
    expect(double.updates).toHaveLength(1);
  });

  it('falls back to the live configuration when nothing is active yet', async () => {
    const double = createDouble({ activeSnapshot: null });

    const result = await shadow(double);

    expect(double.repository.findActive).toHaveBeenCalledTimes(1);
    expect(result.sampleSize).toBe(2);
  });
});
