import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { changeLogActions, changeLogEntityTypes } from './change-log.constants';
import { ChangeLogTransactionError, withChangeLog } from './change-log-transaction';
import { recordChangeLog } from './record-change-log';
import { recordSlaChange } from '../sla/record-sla-change';
import { deleteChangeLogRows } from '../../modules/change-log/delete-change-log-rows';

/*
  W3.16 (`BA-clog-05`) against a real PostgreSQL.

  The unit spec proves the contract on fakes; this one proves what the finding was
  actually about — that a mutation and the change log row describing it are one
  commit. A root client cannot write history at all, and a failing callback leaves
  neither half behind.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('change log transaction boundary (W3.16)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const stamp = Date.now();
  const marker = `clog-w316-${stamp}`;

  const diffFor = (before: string, after: string) => ({
    action: changeLogActions.update,
    resourceType: changeLogEntityTypes.setting,
    resourceId: marker,
    before: { title: before } as never,
    after: { title: after } as never,
    changes: [],
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await deleteChangeLogRows(prisma, { where: { entityId: { startsWith: marker } } });
    await prisma.$disconnect();
  });

  it('refuses a root client, so a log cannot commit on its own', async () => {
    const before = await prisma.changeLog.count({ where: { entityId: marker } });
    await expect(
      recordChangeLog(prisma as never, {
        entityType: changeLogEntityTypes.setting,
        entityId: marker,
        reason: 'root client',
        diff: diffFor('a', 'b') as never,
        actorUserId: null,
      }),
    ).rejects.toBeInstanceOf(ChangeLogTransactionError);
    expect(await prisma.changeLog.count({ where: { entityId: marker } })).toBe(before);
  });

  it('commits the mutation and the log together', async () => {
    await withChangeLog(prisma, async (transaction) => {
      const client = transaction as unknown as PrismaClient;
      await client.appSetting.create({
        data: { key: `${marker}-ok`, value: 'on', scope: 'PRIVATE', isSecret: false, description: 'W3.16' },
      });
      await recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId: marker,
        reason: 'atomic create',
        diff: diffFor('', 'on') as never,
        actorUserId: null,
      });
    });
    expect(await prisma.appSetting.count({ where: { key: `${marker}-ok` } })).toBe(1);
    expect(await prisma.changeLog.count({ where: { entityId: marker } })).toBe(1);
  });

  it('rolls both back when the callback throws', async () => {
    await expect(
      withChangeLog(prisma, async (transaction) => {
        const client = transaction as unknown as PrismaClient;
        await client.appSetting.create({
          data: { key: `${marker}-boom`, value: 'on', scope: 'PRIVATE', isSecret: false, description: 'W3.16' },
        });
        await recordChangeLog(transaction, {
          entityType: changeLogEntityTypes.setting,
          entityId: marker,
          reason: 'about to fail',
          diff: diffFor('on', 'off') as never,
          actorUserId: null,
        });
        throw new Error('mutation failed after the log was written');
      }),
    ).rejects.toThrow('mutation failed after the log was written');
    expect(await prisma.appSetting.count({ where: { key: `${marker}-boom` } })).toBe(0);
    expect(await prisma.changeLog.count({ where: { entityId: marker } })).toBe(1);
  });

  it('lets a log helper be called with a root client because it opens the transaction', async () => {
    // The read-path helpers (`recordSlaChange` here) have no mutation to join, so
    // they open their own transaction instead of refusing the caller.
    await recordSlaChange(prisma as never, {
      action: changeLogActions.update,
      entityType: changeLogEntityTypes.businessHoursCalendar,
      entityId: `${marker}-sla`,
      reason: 'root caller',
      before: { name: 'before' } as never,
      after: { name: 'after' } as never,
      actorUserId: null,
    });
    expect(await prisma.changeLog.count({ where: { entityId: `${marker}-sla` } })).toBe(1);
  });
});
