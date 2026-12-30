import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import { recordSupportBundleExportLifecycleAudit } from './record-support-bundle-export-lifecycle-audit';
import type { SupportBundleExportLifecycleAuditInput } from './record-support-bundle-export-lifecycle-audit';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
const runId = randomUUID();
const exportRequestId = `w921-${runId}`;
const requestId = randomUUID();
const actorUserId = `w921-actor-${runId}`;
const scope = ['audit', 'configuration'] as const;

describeIfDatabase('W9.21 support-bundle lifecycle audit (PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient | undefined;

  const db = (): PrismaClient => {
    if (prisma === undefined) throw new Error('PostgreSQL client not initialized');
    return prisma;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl! }),
    });
    await db().$connect();
  });

  afterAll(async () => {
    const client = prisma;
    if (client === undefined) return;
    try {
      await client.auditLog.deleteMany({ where: { entityId: exportRequestId } });
    } finally {
      await client.$disconnect();
    }
  });

  it('persists generated, failed, interrupted, downloaded, and failed/aborted delivery facts', async () => {
    const events: readonly SupportBundleExportLifecycleAuditInput[] = [
      { event: 'started', actorUserId, requestId, exportRequestId, scope },
      {
        event: 'failed',
        reason: 'generation_failed',
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
      {
        event: 'interrupted',
        reason: 'client_aborted',
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
      { event: 'download-started', actorUserId, requestId, exportRequestId, scope },
      {
        event: 'downloaded',
        bytes: 4_096,
        durationMs: 81,
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
      {
        event: 'download-failed',
        reason: 'download_stream_failed',
        bytes: 23,
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
      {
        event: 'download-failed',
        reason: 'download_audit_failed',
        bytes: 0,
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
      {
        event: 'download-interrupted',
        reason: 'client_aborted',
        bytes: 23,
        actorUserId,
        requestId,
        exportRequestId,
        scope,
      },
    ];

    for (const event of events) {
      await recordSupportBundleExportLifecycleAudit(db() as never, event);
    }

    const rows = await db().auditLog.findMany({
      where: {
        entityType: auditLogEntityTypes.supportBundle,
        entityId: exportRequestId,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(rows.map(({ action }) => action)).toEqual([
      auditLogActions.supportBundleExportStarted,
      auditLogActions.supportBundleExportFailed,
      auditLogActions.supportBundleExportInterrupted,
      auditLogActions.supportBundleExportDownloadStarted,
      auditLogActions.supportBundleExportDownloaded,
      auditLogActions.supportBundleExportDownloadFailed,
      auditLogActions.supportBundleExportDownloadFailed,
      auditLogActions.supportBundleExportDownloadInterrupted,
    ]);
    expect(rows.every((row) => row.requestId === requestId)).toBe(true);
    expect(rows.every((row) => row.actorUserId === actorUserId)).toBe(true);
    expect(rows.every((row) => row.actionSchemaVersion === 1)).toBe(true);
    expect(rows[0]?.metadata).toEqual({ scope });
    expect(rows[1]?.metadata).toEqual({ reason: 'generation_failed', scope });
    expect(rows[2]?.metadata).toEqual({ reason: 'client_aborted', scope });
    expect(rows[3]?.metadata).toEqual({ scope });
    expect(rows[4]?.metadata).toEqual({ bytes: 4_096, durationMs: 81, scope });
    expect(rows[5]?.metadata).toEqual({
      bytes: 23,
      reason: 'download_stream_failed',
      scope,
    });
    expect(rows[6]?.metadata).toEqual({
      bytes: 0,
      reason: 'download_audit_failed',
      scope,
    });
    expect(rows[7]?.metadata).toEqual({
      bytes: 23,
      reason: 'client_aborted',
      scope,
    });
  });
});
