import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { computeCliManifestDigest } from './cli-manifest-digest';
import { runCheckpointedSnapshotBackfill } from '../config-version-snapshots';
import { cliBudgetFor } from './cli-command-manifest';
import { createCliPrismaClient } from './cli-database';
import { computeConfigSnapshotIntegrity } from '../../modules/config-versioning/config-snapshot-integrity';
import {
  claimCliOperation,
  commitCliOperationCheckpoint,
  completeCliOperation,
} from './cli-operation-checkpoints';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

describeIfDatabase('generic CLI durable resume and fencing (real PostgreSQL, W1.17)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl! }) });
    await prisma.$connect();
    await prisma.$executeRaw`
      CREATE TABLE IF NOT EXISTS "__W117CliResumeCounter" (
        "operationId" UUID PRIMARY KEY,
        "value" INTEGER NOT NULL DEFAULT 0
      )
    `;
  });

  afterAll(async () => {
    try {
      if (prisma !== undefined) await prisma.$executeRaw`DROP TABLE IF EXISTS "__W117CliResumeCounter"`;
    } finally {
      if (prisma !== undefined) await prisma.$disconnect();
    }
  });

  function claimInput(operationId: string, rollbackProof = false) {
    return {
      operationId,
      command: 'assets-import',
      commandVersion: 1,
      target: { environment: 'staging' as const, fingerprint: 'abcdef123456' },
      inputManifestDigest: computeCliManifestDigest({ sourceDigest: 'c'.repeat(64), rows: 2 }),
      readCurrentStateManifest: async (transaction: Prisma.TransactionClient) => {
        const rows = await transaction.$queryRaw<Array<{ value: number }>>`
          SELECT "value" FROM "__W117CliResumeCounter" WHERE "operationId" = ${operationId}::uuid
        `;
        return {
          imported: rows[0]?.value ?? 0,
          ...(rollbackProof ? { rollbackProof: true } : {}),
        };
      },
      audit: { mode: 'test-only' as const, operatorUserId: null, reason: 'W1.17 PostgreSQL resume proof' },
      leaseDurationMs: 30_000,
      transactionTimeoutMs: 10_000,
    };
  }

  async function countFor(operationId: string): Promise<number> {
    const rows = await prisma.$queryRaw<Array<{ value: number }>>`
      SELECT "value" FROM "__W117CliResumeCounter" WHERE "operationId" = ${operationId}::uuid
    `;
    return rows[0]?.value ?? 0;
  }

  it('binds resume to command version, target, input and state, and fences stale workers', async () => {
    const operationId = randomUUID();
    const state0 = computeCliManifestDigest({ imported: 0 });
    const state1 = computeCliManifestDigest({ imported: 1 });
    const state2 = computeCliManifestDigest({ imported: 2 });
    const firstClaim = await claimCliOperation(prisma, claimInput(operationId));
    expect(firstClaim.kind).toBe('claimed');
    if (firstClaim.kind !== 'claimed') throw new Error('expected first operation lease');
    const staleLease = firstClaim.lease;

    await expect(claimCliOperation(prisma, claimInput(operationId))).rejects.toMatchObject({
      code: 'CLI_CHECKPOINT_LEASE_ACTIVE',
    });
    await expect(claimCliOperation(prisma, {
      ...claimInput(operationId),
      inputManifestDigest: computeCliManifestDigest({ sourceDigest: 'different', rows: 2 }),
    })).rejects.toMatchObject({ code: 'CLI_CHECKPOINT_IDENTITY_MISMATCH' });
    await expect(claimCliOperation(prisma, {
      ...claimInput(operationId),
      target: { environment: 'staging', fingerprint: '123456abcdef' },
    })).rejects.toMatchObject({ code: 'CLI_CHECKPOINT_IDENTITY_MISMATCH' });

    // Simulate lease expiry using PostgreSQL time. The old UUID can no longer pass
    // the store's atomic token/expiry/sequence/state CAS even if its process wakes.
    await prisma.$executeRaw`
      UPDATE "CliOperationCheckpoint"
      SET "leaseExpiresAt" = NOW() - INTERVAL '1 second'
      WHERE "operationId" = ${operationId}::uuid
    `;
    // Drop the original pool before resuming: durable state, not process memory,
    // must be sufficient to acquire the expired operation after a restart.
    await prisma.$disconnect();
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl! }) });
    await prisma.$connect();
    const resumedClaim = await claimCliOperation(prisma, claimInput(operationId));
    expect(resumedClaim.kind).toBe('claimed');
    if (resumedClaim.kind !== 'claimed') throw new Error('expected resumed operation lease');
    const resumedLease = resumedClaim.lease;
    expect(resumedLease.snapshot.attempts).toBe(2);

    const staleWork = jest.fn(async () => ({
      cursor: { lastKey: 99 }, progress: 99, result: undefined,
    }));
    await expect(commitCliOperationCheckpoint(prisma, staleLease, staleWork))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_LEASE_LOST' });
    expect(staleWork).not.toHaveBeenCalled();
    expect(await countFor(operationId)).toBe(0);

    const firstCheckpoint = await commitCliOperationCheckpoint(prisma, resumedLease, async (transaction) => {
      await transaction.$executeRaw`
        INSERT INTO "__W117CliResumeCounter" ("operationId", "value") VALUES (${operationId}::uuid, 1)
        ON CONFLICT ("operationId") DO UPDATE
        SET "value" = "__W117CliResumeCounter"."value" + 1
      `;
      return {
        cursor: { lastKey: 1 }, progress: 1, counts: { imported: 1 },
        result: 'first chunk',
      };
    });
    expect(firstCheckpoint).toMatchObject({
      result: 'first chunk',
      snapshot: { status: 'CHECKPOINTED', checkpointSequence: 1, cursor: { lastKey: 1 }, progress: 1, stateManifestDigest: state1 },
    });
    expect(await countFor(operationId)).toBe(1);

    await prisma.$executeRaw`
      UPDATE "__W117CliResumeCounter" SET "value" = 0 WHERE "operationId" = ${operationId}::uuid
    `;
    await expect(claimCliOperation(prisma, claimInput(operationId))).rejects.toMatchObject({
      code: 'CLI_CHECKPOINT_STATE_DIGEST_MISMATCH',
    });
    await prisma.$executeRaw`
      UPDATE "__W117CliResumeCounter" SET "value" = 1 WHERE "operationId" = ${operationId}::uuid
    `;
    const concurrentClaims = await Promise.allSettled([
      claimCliOperation(prisma, claimInput(operationId)),
      claimCliOperation(prisma, claimInput(operationId)),
    ]);
    const concurrentWinners = concurrentClaims.filter((result) => result.status === 'fulfilled');
    const concurrentLosers = concurrentClaims.filter((result) => result.status === 'rejected');
    expect(concurrentWinners).toHaveLength(1);
    expect(concurrentLosers).toHaveLength(1);
    expect(concurrentLosers[0]).toMatchObject({ reason: { code: 'CLI_CHECKPOINT_LEASE_ACTIVE' } });
    const winner = concurrentWinners[0];
    if (winner?.status !== 'fulfilled' || winner.value.kind !== 'claimed') {
      throw new Error('expected exactly one concurrent resume lease');
    }
    const secondLease = winner.value.lease;
    expect(secondLease.snapshot).toMatchObject({
      checkpointSequence: 1,
      cursor: { lastKey: 1 },
      progress: 1,
      counts: { imported: 1 },
    });

    await expect(commitCliOperationCheckpoint(prisma, resumedLease, staleWork))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_LEASE_LOST' });
    const secondCheckpoint = await commitCliOperationCheckpoint(prisma, secondLease, async (transaction, current) => {
      expect(current.cursor).toEqual({ lastKey: 1 });
      await transaction.$executeRaw`
        INSERT INTO "__W117CliResumeCounter" ("operationId", "value") VALUES (${operationId}::uuid, 1)
        ON CONFLICT ("operationId") DO UPDATE
        SET "value" = "__W117CliResumeCounter"."value" + 1
      `;
      return {
        cursor: { lastKey: 2 }, progress: 2, counts: { imported: 2 },
        result: 'second chunk',
      };
    });
    expect(secondCheckpoint.snapshot.checkpointSequence).toBe(2);
    expect(await countFor(operationId)).toBe(2);

    const finalClaim = await claimCliOperation(prisma, claimInput(operationId));
    expect(finalClaim.kind).toBe('claimed');
    if (finalClaim.kind !== 'claimed') throw new Error('expected finalization lease');
    const completed = await completeCliOperation(prisma, finalClaim.lease, async (transaction, current) => {
      expect(current.checkpointSequence).toBe(2);
      const rows = await transaction.$queryRaw<Array<{ value: number }>>`
        SELECT "value" FROM "__W117CliResumeCounter" WHERE "operationId" = ${operationId}::uuid
      `;
      return { counts: { imported: rows[0]?.value ?? 0 }, result: rows[0]?.value ?? 0 };
    });
    expect(completed).toMatchObject({ result: 2, snapshot: { status: 'COMPLETED', checkpointSequence: 2 } });

    const idempotent = await claimCliOperation(prisma, claimInput(operationId));
    expect(idempotent.kind).toBe('completed');
    if (idempotent.kind === 'completed') expect(idempotent.snapshot.stateManifestDigest).toBe(state2);

    const stored = await prisma.cliOperationCheckpoint.findUniqueOrThrow({ where: { operationId } });
    expect(stored).toMatchObject({
      status: 'COMPLETED',
      checkpointSequence: 2,
      attempts: 4,
      stateManifestDigest: state2,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    expect(await prisma.cliOperationCheckpointEvent.findMany({
      where: { operationId }, orderBy: { sequence: 'asc' },
      select: { sequence: true, progress: true, beforeManifestDigest: true, afterManifestDigest: true },
    })).toEqual([
      { sequence: 1, progress: 1, beforeManifestDigest: state0, afterManifestDigest: state1 },
      { sequence: 2, progress: 2, beforeManifestDigest: state1, afterManifestDigest: state2 },
    ]);
    const auditRows = await prisma.auditLog.findMany({
      where: { requestId: operationId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { metadata: true },
    });
    const outcomes = auditRows.map(({ metadata }) => (metadata as Record<string, unknown>).outcome);
    expect(outcomes.filter((outcome) => outcome === 'started')).toHaveLength(4);
    expect(outcomes.filter((outcome) => outcome === 'checkpoint')).toHaveLength(2);
    expect(outcomes.at(-1)).toBe('completed');
    expect(JSON.stringify(auditRows)).not.toContain('sourceDigest');
  });

  it('adopts the shared store for bounded config-snapshot backfill chunks on PostgreSQL', async () => {
    const latest = await prisma.configVersion.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
    const firstVersion = (latest?.version ?? 100) + 10;
    if (firstVersion + 2 > 2_147_483_647) throw new Error('test version range exhausted');
    const versions = [firstVersion, firstVersion + 1, firstVersion + 2];
    await prisma.configVersion.createMany({
      data: versions.map((version) => ({
        version,
        snapshot: { fixture: 'w117-checkpoint-backfill', version } as Prisma.InputJsonValue,
        snapshotHash: null,
        snapshotBytes: null,
      })),
    });

    try {
      const operationId = randomUUID();
      const result = await runCheckpointedSnapshotBackfill({
        client: prisma,
        operationId,
        target: { environment: 'staging', fingerprint: 'abcdef123456' },
        audit: { mode: 'test-only', operatorUserId: null, reason: 'W1.17 PostgreSQL CLI caller adoption' },
        pageSize: 2,
      });
      expect(result).toMatchObject({
        status: 'COMPLETED',
        backfilled: 3,
        snapshot: {
          command: 'config-version-snapshots',
          commandVersion: 2,
          status: 'COMPLETED',
          checkpointSequence: 2,
          progress: 3,
          counts: { checked: 3, untracked: 3, backfilled: 3, corrupt: 0 },
        },
      });
      const rows = await prisma.configVersion.findMany({
        where: { version: { in: versions } },
        orderBy: { version: 'asc' },
        select: { version: true, snapshot: true, snapshotHash: true, snapshotBytes: true },
      });
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(computeConfigSnapshotIntegrity(row.snapshot)).toEqual({
          hash: row.snapshotHash,
          bytes: row.snapshotBytes,
        });
      }
      const events = await prisma.cliOperationCheckpointEvent.findMany({
        where: { operationId },
        orderBy: { sequence: 'asc' },
        select: { sequence: true, progress: true, cursor: true, beforeManifestDigest: true, afterManifestDigest: true },
      });
      expect(events).toHaveLength(2);
      expect(events.map(({ progress }) => progress)).toEqual([2, 3]);
      expect(events[0]?.afterManifestDigest).toBe(events[1]?.beforeManifestDigest);
      expect(events.map(({ cursor }) => cursor)).toEqual([
        { afterVersion: firstVersion + 1 },
        { afterVersion: firstVersion + 2 },
      ]);
      const auditRows = await prisma.auditLog.findMany({
        where: { requestId: operationId },
        select: { metadata: true },
      });
      expect(auditRows.map(({ metadata }) => (metadata as Record<string, unknown>).outcome)).toContain('completed');
      expect(JSON.stringify(auditRows)).not.toContain('fixture');
    } finally {
      await prisma.configVersion.deleteMany({ where: { version: { in: versions } } });
    }
  });

  it('records representative statement, row, transaction and runtime budgets on PostgreSQL', async () => {
    const budget = cliBudgetFor('config-version-snapshots');
    const fixtureRows = 8_000;
    const pageSize = budget.maxRowsPerChunk;
    const payload = 'w117-cli-budget-fixture'.padEnd(1_024, 'x');
    const latest = await prisma.configVersion.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
    const firstVersion = (latest?.version ?? 100) + 10;
    if (firstVersion + fixtureRows > 2_147_483_647) throw new Error('test version range exhausted');
    const versions = Array.from({ length: fixtureRows }, (_, index) => firstVersion + index);
    await prisma.configVersion.createMany({
      data: versions.map((version) => ({
        version,
        snapshot: { fixture: 'w117-cli-budget-measurement', version, payload } as Prisma.InputJsonValue,
        snapshotHash: null,
        snapshotBytes: null,
      })),
    });

    const handle = createCliPrismaClient({
      connectionString: databaseUrl!,
      command: 'config-version-snapshots',
      budget,
    });
    const operationId = randomUUID();
    try {
      const result = await runCheckpointedSnapshotBackfill({
        client: handle.prisma,
        operationId,
        target: { environment: 'staging', fingerprint: 'abcdef123456' },
        audit: { mode: 'test-only', operatorUserId: null, reason: 'W1.17 disposable budget measurement' },
        pageSize,
        budget,
        databaseStats: handle.stats,
      });
      const stats = handle.stats();
      const events = await prisma.cliOperationCheckpointEvent.findMany({
        where: { operationId },
        orderBy: { sequence: 'asc' },
        select: { progress: true },
      });
      let previousProgress = 0;
      const rowsPerChunk = events.map(({ progress }) => {
        const rows = progress - previousProgress;
        previousProgress = progress;
        return rows;
      });
      const observedMaxRowsPerChunk = Math.max(...rowsPerChunk);
      const measurement = {
        command: 'config-version-snapshots',
        fixtureRows,
        fixtureBytesPerRow: payload.length,
        rowsPerChunk,
        observedMaxRowsPerChunk,
        maxRowsPerChunk: budget.maxRowsPerChunk,
        statements: stats.statements,
        maxStatements: budget.maxStatements,
        transactions: stats.transactionCount,
        maxTransactionMs: Math.ceil(stats.maxTransactionMs),
        transactionTimeoutMs: budget.transactionTimeoutMs,
        elapsedMs: Math.ceil(stats.elapsedMs),
        maxRuntimeMs: budget.maxRuntimeMs,
      };
      console.info(`W1.17_CLI_BUDGET_MEASUREMENT ${JSON.stringify(measurement)}`);

      expect(result).toMatchObject({
        status: 'COMPLETED',
        backfilled: fixtureRows,
        snapshot: {
          checkpointSequence: fixtureRows / pageSize,
          progress: fixtureRows,
          counts: { checked: fixtureRows, untracked: fixtureRows, backfilled: fixtureRows, corrupt: 0 },
        },
      });
      expect(rowsPerChunk).toHaveLength(fixtureRows / pageSize);
      expect(observedMaxRowsPerChunk).toBe(pageSize);
      expect(observedMaxRowsPerChunk).toBeLessThanOrEqual(budget.maxRowsPerChunk);
      expect(stats.statements).toBeGreaterThan(0);
      expect(stats.statements).toBeLessThan(budget.maxStatements);
      expect(stats.transactionCount).toBeGreaterThan(0);
      expect(stats.maxTransactionMs).toBeLessThanOrEqual(budget.transactionTimeoutMs);
      expect(stats.elapsedMs).toBeGreaterThan(0);
      expect(stats.elapsedMs).toBeLessThanOrEqual(budget.maxRuntimeMs);
    } finally {
      await handle.prisma.$disconnect();
      await prisma.configVersion.deleteMany({ where: { version: { in: versions } } });
    }
  });

  it('rolls back domain writes and checkpoint evidence when the audit insert fails', async () => {
    const operationId = randomUUID();
    const state0 = computeCliManifestDigest({ imported: 0, rollbackProof: true });
    const claim = await claimCliOperation(prisma, claimInput(operationId, true));
    expect(claim.kind).toBe('claimed');
    if (claim.kind !== 'claimed') throw new Error('expected rollback test lease');

    await prisma.$executeRaw`DROP TRIGGER IF EXISTS "w117_reject_checkpoint_audit_trigger" ON "AuditLog"`;
    await prisma.$executeRaw`DROP FUNCTION IF EXISTS "w117_reject_checkpoint_audit"()`;
    await prisma.$executeRaw`
      CREATE FUNCTION "w117_reject_checkpoint_audit"() RETURNS trigger
      LANGUAGE plpgsql AS $w117$
      BEGIN
        IF NEW."action" = 'cli.command.executed' AND NEW."metadata"->>'outcome' = 'checkpoint' THEN
          RAISE EXCEPTION 'w117 integration rejects checkpoint audit';
        END IF;
        RETURN NEW;
      END;
      $w117$
    `;
    await prisma.$executeRaw`
      CREATE TRIGGER "w117_reject_checkpoint_audit_trigger"
      BEFORE INSERT ON "AuditLog"
      FOR EACH ROW EXECUTE FUNCTION "w117_reject_checkpoint_audit"()
    `;

    try {
      await expect(commitCliOperationCheckpoint(prisma, claim.lease, async (transaction) => {
        await transaction.$executeRaw`
          INSERT INTO "__W117CliResumeCounter" ("operationId", "value") VALUES (${operationId}::uuid, 1)
          ON CONFLICT ("operationId") DO UPDATE
          SET "value" = "__W117CliResumeCounter"."value" + 1
        `;
        return {
          cursor: { lastKey: 1 }, progress: 1, counts: { imported: 1 },
          result: 'must roll back',
        };
      })).rejects.toThrow('w117 integration rejects checkpoint audit');
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS "w117_reject_checkpoint_audit_trigger" ON "AuditLog"`;
      await prisma.$executeRaw`DROP FUNCTION IF EXISTS "w117_reject_checkpoint_audit"()`;
    }

    expect(await countFor(operationId)).toBe(0);
    const row = await prisma.cliOperationCheckpoint.findUniqueOrThrow({ where: { operationId } });
    expect(row).toMatchObject({ status: 'RUNNING', checkpointSequence: 0, stateManifestDigest: state0 });
    expect(await prisma.cliOperationCheckpointEvent.count({ where: { operationId } })).toBe(0);
    const auditRows = await prisma.auditLog.findMany({ where: { requestId: operationId }, select: { metadata: true } });
    expect(auditRows).toHaveLength(1);
    expect((auditRows[0]?.metadata as Record<string, unknown>).outcome).toBe('started');
  });
});
