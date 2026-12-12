import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { recordShadowEvidence } from './record-shadow-evidence';
import type { ConfigShadowEvidence } from './config-versioning.types';

/*
  W3.64 (`BA-config-versioning-12`) against a real PostgreSQL.

  The unit spec proves the statement and the audit payload. Only the database can prove
  what the finding was actually about: after a run, the row **is** SHADOW, the evidence
  **is** on it, the audit entry **is** in the chained log - and a version whose decision
  has already been taken cannot receive evidence afterwards. The audit writer takes a
  shared chain lock (`pg_advisory_xact_lock_shared`) inside this transaction, so a
  double that only pretends would not exercise it.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const stamp = `${Date.now()}-${process.pid}`;
const snapshot = createConfigSnapshotFixture();

const evidence: ConfigShadowEvidence = {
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
  actorUserId: null,
};

describeIfDatabase('config version shadow evidence (W3.64)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const createdIds: string[] = [];

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    if (createdIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { entityType: 'config_version', entityId: { in: createdIds } },
      });
      await prisma.configVersion.deleteMany({ where: { id: { in: createdIds } } });
    }
    await prisma.$disconnect();
  });

  async function createVersion(status: 'DRAFT' | 'VALIDATED' | 'ACTIVE'): Promise<string> {
    const latest = await prisma.configVersion.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
    const row = await prisma.configVersion.create({
      data: {
        version: (latest?.version ?? 0) + 1,
        status,
        snapshot,
        releaseNotes: `W3.64 ${stamp}`,
      },
      select: { id: true },
    });
    createdIds.push(row.id);
    return row.id;
  }

  it('turns a validated version into SHADOW and keeps the evidence on the row', async () => {
    const id = await createVersion('VALIDATED');

    await recordShadowEvidence(prisma as unknown as PrismaService, {
      versionId: id,
      version: 1,
      status: 'VALIDATED',
      evidence,
    });

    const row = await prisma.configVersion.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('SHADOW');
    expect(row.shadowedAt?.toISOString()).toBe('2026-12-07T09:00:00.000Z');
    expect(row.shadowResult).toMatchObject({ accepted: true, mismatchRatio: 0.02, policyVersion: 2 });
    const audit = await prisma.auditLog.findMany({
      where: { entityType: 'config_version', entityId: id, action: 'config_version.shadow' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toMatchObject({
      accepted: true,
      sampleSize: 200,
      policyVersion: 2,
      // W3.91: coverage is part of the audited verdict, counts only.
      coverageRatio: 1,
      coveredStrata: 1,
      strata: 1,
    });
  });

  it('refuses evidence on a version whose decision has already been taken', async () => {
    const id = await createVersion('ACTIVE');

    await expect(
      recordShadowEvidence(prisma as unknown as PrismaService, {
        versionId: id,
        version: 1,
        status: 'VALIDATED',
        evidence,
      }),
    ).rejects.toMatchObject({ code: configVersioningErrorCodes.stale });

    const row = await prisma.configVersion.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('ACTIVE');
    expect(row.shadowResult).toBeNull();
    const audit = await prisma.auditLog.count({
      where: { entityType: 'config_version', entityId: id, action: 'config_version.shadow' },
    });
    expect(audit).toBe(0);
  });
});
