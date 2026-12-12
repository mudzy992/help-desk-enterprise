import { configVersioningErrorCodes } from './config-versioning.constants';
import {
  assertConfigVersionShadowable,
  recordShadowEvidence,
  shadowableConfigVersionStatuses,
} from './record-shadow-evidence';
import type { ConfigShadowEvidence } from './config-versioning.types';

/*
 * W3.64 (`BA-config-versioning-12`): the run and the status it implies are one
 * statement. Two statements could land the evidence on a version that moved in
 * between - the failure mode W3.27 taught this module to stop making.
 */

type Call = Record<string, unknown>;

function evidence(overrides: Partial<ConfigShadowEvidence> = {}): ConfigShadowEvidence {
  return {
    sampleSize: 200,
    routingGroupMismatches: 3,
    slaRuleMismatches: 2,
    ticketsWithMismatch: 4,
    mismatchRatio: 0.02,
    maxMismatchRatio: 0.1,
    policyVersion: 2,
    coverage: {
      windowSize: 200,
      strata: 1,
      coveredStrata: 1,
      ratio: 1,
      dimensions: {
        originUnit: { strata: 1, covered: 1, ratio: 1 },
        service: { strata: 1, covered: 1, ratio: 1 },
        priority: { strata: 1, covered: 1, ratio: 1 },
      },
    },
    minCoverageRatio: 0,
    accepted: true,
    reason: 'accepted',
    runAt: '2026-12-07T09:00:00.000Z',
    actorUserId: 'user-1',
    ...overrides,
  };
}

function createDouble(updatedCount = 1) {
  const updateMany: Call[] = [];
  const auditRows: Call[] = [];
  const transaction = {
    // The real audit writer takes the chain lock through `$executeRaw` (W3.19).
    $executeRaw: jest.fn(async () => 1),
    configVersion: {
      updateMany: jest.fn(async (args: Call) => {
        updateMany.push(args);
        return { count: updatedCount };
      }),
    },
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async (row: Call) => {
        auditRows.push(row);
        return {};
      }),
    },
  };
  const prisma = {
    $transaction: jest.fn(async (operation: (tx: unknown) => Promise<unknown>) => operation(transaction)),
  };
  return { prisma, transaction, updateMany, auditRows };
}

describe('recordShadowEvidence (BA-config-versioning-12)', () => {
  it('moves a validated version to SHADOW and writes the evidence in the same statement', async () => {
    const double = createDouble();

    await recordShadowEvidence(double.prisma as never, {
      versionId: 'version-7',
      version: 7,
      status: 'VALIDATED',
      evidence: evidence(),
    });

    expect(double.updateMany).toHaveLength(1);
    expect(double.updateMany[0]).toMatchObject({
      where: { id: 'version-7', status: { in: [...shadowableConfigVersionStatuses] } },
      data: {
        status: 'SHADOW',
        shadowedAt: new Date('2026-12-07T09:00:00.000Z'),
        shadowedByUserId: 'user-1',
      },
    });
    expect((double.updateMany[0]?.data as Record<string, unknown>).shadowResult).toMatchObject({
      accepted: true,
      mismatchRatio: 0.02,
      policyVersion: 2,
    coverage: {
      windowSize: 200,
      strata: 1,
      coveredStrata: 1,
      ratio: 1,
      dimensions: {
        originUnit: { strata: 1, covered: 1, ratio: 1 },
        service: { strata: 1, covered: 1, ratio: 1 },
        priority: { strata: 1, covered: 1, ratio: 1 },
      },
    },
    minCoverageRatio: 0,
    });
  });

  it('leaves a draft a draft: shadowing is not validation', async () => {
    const double = createDouble();

    await recordShadowEvidence(double.prisma as never, {
      versionId: 'version-7',
      version: 7,
      status: 'DRAFT',
      evidence: evidence(),
    });

    expect((double.updateMany[0]?.data as Record<string, unknown>).status).toBe('DRAFT');
  });

  it('writes the audit row with exactly the allowlisted fields', async () => {
    const double = createDouble();

    await recordShadowEvidence(double.prisma as never, {
      versionId: 'version-7',
      version: 7,
      status: 'VALIDATED',
      evidence: evidence(),
    });

    expect(double.auditRows).toHaveLength(1);
    expect(double.auditRows[0]).toMatchObject({
      data: {
        action: 'config_version.shadow',
        entityType: 'config_version',
        entityId: 'version-7',
        actorUserId: 'user-1',
        metadata: {
          version: 7,
          sampleSize: 200,
          routingGroupMismatches: 3,
          slaRuleMismatches: 2,
          mismatchRatio: 0.02,
          maxMismatchRatio: 0.1,
          accepted: true,
          policyVersion: 2,
          // W3.91: coverage is part of the recorded verdict - counts, never tickets.
          coverageRatio: 1,
          coveredStrata: 1,
          strata: 1,
        },
      },
    });
  });

  it('refuses to write evidence onto a version that left the shadowable state', async () => {
    const double = createDouble(0);

    await expect(
      recordShadowEvidence(double.prisma as never, {
        versionId: 'version-7',
        version: 7,
        status: 'VALIDATED',
        evidence: evidence(),
      }),
    ).rejects.toMatchObject({ code: configVersioningErrorCodes.stale });
    expect(double.auditRows).toHaveLength(0);
  });

  it('refuses to shadow a version whose decision has already been taken', () => {
    for (const status of ['ACTIVE', 'ROLLED_BACK']) {
      expect(() => assertConfigVersionShadowable(status)).toThrow(
        expect.objectContaining({ code: configVersioningErrorCodes.shadowNotReady }),
      );
    }
    for (const status of shadowableConfigVersionStatuses) {
      expect(() => assertConfigVersionShadowable(status)).not.toThrow();
    }
  });
});
