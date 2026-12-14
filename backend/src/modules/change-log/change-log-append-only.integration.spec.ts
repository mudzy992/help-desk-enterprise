import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { buildChangeLogDiff } from './build-change-log-diff';
import { changeLogActions, changeLogEntityTypes } from './change-log.constants';
import { enterChangeLogMaintenance } from './enter-change-log-maintenance';
import { recordChangeLog } from './record-change-log';
import { withChangeLog } from './change-log-transaction';
import { verifyChangeLogChain } from './verify-change-log-chain';
import { deleteChangeLogRows } from './delete-change-log-rows';

/*
  W3.72 (`BA-clog-08`) against a real PostgreSQL.

  The unit specs prove the arithmetic of the chain and the shape of a maintenance
  session; this one proves the two claims that only a database can keep:

    1. a row written through the recorder verifies, and an edited row does not;
    2. UPDATE/DELETE/TRUNCATE are refused by the database itself unless the session
       named itself, and every allowed rewrite is recorded.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('change log append-only and chain (W3.72)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const marker = `clog-w372-${Date.now()}`;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await deleteChangeLogRows(
      prisma as never,
      { where: { entityId: { startsWith: marker } } },
      'integration test cleanup',
    );
    await prisma.$executeRaw`DELETE FROM "ChangeLogCheckpoint" WHERE "note" LIKE ${`%${marker}%`}`;
    await prisma.$disconnect();
  });

  const write = async (reason: string, after: string) =>
    withChangeLog(prisma, async (transaction) => {
      await recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId: marker,
        reason,
        diff: buildChangeLogDiff({
          action: changeLogActions.update,
          resourceType: changeLogEntityTypes.setting,
          resourceId: marker,
          before: { value: 'local' },
          after: { value: after },
        }),
        actorUserId: null,
      });
    });

  it('writes rows that verify, and links each one to the previous', async () => {
    await write('first change', 'entra_ad');
    await write('second change', 'local');

    const rows = await prisma.changeLog.findMany({
      where: { entityId: marker },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        entityType: true,
        entityId: true,
        reason: true,
        actorUserId: true,
        /*
          W1.10 (`BA-xcut-12`): this projection used to stop at the v1/v2 columns. From
          v3 on the hash covers the correlation ids and from v2 the actor snapshot, so
          handing the verifier a row whose `select` dropped them makes it re-hash with
          `null`s and report HASH_MISMATCH — a break that exists only in the query.
          Everything the envelope hashes must be selected.
        */
        actorType: true,
        actorSubject: true,
        actorLabel: true,
        requestId: true,
        causationId: true,
        idempotencyKey: true,
        diff: true,
        createdAt: true,
        hashVersion: true,
        chainPartition: true,
        previousHash: true,
        hash: true,
        sealedAt: true,
      },
    });

    expect(rows).toHaveLength(2);
    expect(rows[1].previousHash).toBe(rows[0].hash);
    expect(
      verifyChangeLogChain({ records: rows.map((row) => ({ ...row, diff: row.diff as never })) }),
    ).toMatchObject({ ok: true, checked: 2 });
  });

  it('refuses an update even when the recorder is bypassed', async () => {
    const [row] = await prisma.changeLog.findMany({ where: { entityId: marker }, orderBy: { createdAt: 'asc' } });

    await expect(
      prisma.changeLog.update({ where: { id: row.id }, data: { reason: 'rewritten' } }),
    ).rejects.toThrow(/CHANGELOG_APPEND_ONLY/);
  });

  it('refuses a delete outside a maintenance session', async () => {
    const [row] = await prisma.changeLog.findMany({ where: { entityId: marker }, orderBy: { createdAt: 'asc' } });

    await expect(prisma.changeLog.delete({ where: { id: row.id } })).rejects.toThrow(
      /CHANGELOG_APPEND_ONLY/,
    );
  });

  it('refuses a truncate outside a maintenance session', async () => {
    await expect(prisma.$executeRawUnsafe('TRUNCATE TABLE "ChangeLog"')).rejects.toThrow(
      /CHANGELOG_APPEND_ONLY/,
    );
  });

  it('allows a named rewrite, seals the row and records the statement', async () => {
    const [row] = await prisma.changeLog.findMany({ where: { entityId: marker }, orderBy: { createdAt: 'asc' } });

    await prisma.$transaction(async (transaction) => {
      await enterChangeLogMaintenance(transaction as never, `integration test ${marker}`);
      await transaction.changeLog.update({
        where: { id: row.id },
        data: { reason: 'redacted by policy' },
      });
    });

    const sealed = await prisma.changeLog.findUniqueOrThrow({ where: { id: row.id } });
    expect(sealed.sealedAt).not.toBeNull();
    const ledger = await prisma.changeLogMaintenance.findMany({
      where: { reason: `integration test ${marker}` },
    });
    expect(ledger.length).toBeGreaterThanOrEqual(1);
    expect(ledger[0]).toMatchObject({ operation: 'UPDATE', rowsAffected: 1 });
  });

  it('refuses to rewrite the maintenance ledger itself', async () => {
    const [entry] = await prisma.changeLogMaintenance.findMany({
      where: { reason: `integration test ${marker}` },
    });

    await expect(
      prisma.$executeRawUnsafe(`DELETE FROM "ChangeLogMaintenance" WHERE "id" = '${entry.id}'`),
    ).rejects.toThrow(/CHANGELOG_MAINTENANCE_LEDGER_IMMUTABLE/);
  });

  it('deletes through the named helper, which is what tests and retention use', async () => {
    await deleteChangeLogRows(
      prisma as never,
      { where: { entityId: marker } },
      'integration test cleanup',
    );
    expect(await prisma.changeLog.count({ where: { entityId: marker } })).toBe(0);
  });
});
