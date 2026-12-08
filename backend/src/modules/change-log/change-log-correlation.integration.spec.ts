import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { buildChangeLogDiff } from './build-change-log-diff';
import {
  changeLogActions,
  changeLogEntityTypes,
  changeLogErrorCodes,
} from './change-log.constants';
import { recordChangeLog } from './record-change-log';
import { withChangeLog } from './change-log-transaction';
import { deleteChangeLogRows } from './delete-change-log-rows';

/*
  W3.78 (`BA-clog-14`) against a real PostgreSQL.

  Three claims can only be proven by the database: the sequence is assigned and
  strictly increasing without the application ordering anything, the idempotency
  index refuses a second row for the same operation, and the correlation the
  recorder wrote really is what a reader can query by.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('change log correlation (W3.78)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const stamp = Date.now();
  const marker = `clog-w378-${stamp}`;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await deleteChangeLogRows(prisma, { where: { entityId: { startsWith: marker } } });
    await prisma.$disconnect();
  });

  const diffFor = (entityId: string, after: string) =>
    buildChangeLogDiff({
      action: changeLogActions.update,
      resourceType: changeLogEntityTypes.setting,
      resourceId: entityId,
      before: { value: 'local' },
      after: { value: after },
    });

  it('gives every row a place in one order, without the app sequencing anything', async () => {
    const first = `${marker}-a`;
    const second = `${marker}-b`;
    await withChangeLog(prisma, (transaction) =>
      recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId: first,
        reason: 'first',
        actorUserId: null,
        diff: diffFor(first, 'one'),
        requestId: 'req-w378',
      }),
    );
    await withChangeLog(prisma, (transaction) =>
      recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId: second,
        reason: 'second',
        actorUserId: null,
        diff: diffFor(second, 'two'),
        requestId: 'req-w378',
        causationId: first,
      }),
    );

    const rows = await prisma.changeLog.findMany({
      where: { entityId: { in: [first, second] } },
      orderBy: { sequence: 'asc' },
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]?.sequence).not.toBeNull();
    expect(rows[1]?.sequence).not.toBeNull();
    expect(rows[1]!.sequence! > rows[0]!.sequence!).toBe(true);
    // One request, two changes: the trace reads both, in order.
    const traced = await prisma.changeLog.findMany({
      where: { requestId: 'req-w378' },
      orderBy: { sequence: 'asc' },
    });
    expect(traced.map((row) => row.entityId)).toEqual([first, second]);
    expect(traced[1]?.causationId).toBe(first);
  });

  it('refuses a replayed idempotent operation instead of recording it twice', async () => {
    const entityId = `${marker}-replay`;
    const input = {
      entityType: changeLogEntityTypes.setting,
      entityId,
      reason: 'rotate',
      actorUserId: null,
      diff: diffFor(entityId, 'one'),
      idempotencyKey: `${marker}-op-1`,
    };
    await withChangeLog(prisma, (transaction) => recordChangeLog(transaction, input));

    await expect(
      withChangeLog(prisma, (transaction) => recordChangeLog(transaction, input)),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.idempotencyReplay });

    expect(await prisma.changeLog.count({ where: { entityId } })).toBe(1);
  });

  it('still records two operations that claim different keys', async () => {
    const entityId = `${marker}-two-ops`;
    for (const key of [`${marker}-op-a`, `${marker}-op-b`]) {
      const diff = diffFor(entityId, key);
      await withChangeLog(prisma, (transaction) =>
        recordChangeLog(transaction, {
          entityType: changeLogEntityTypes.setting,
          entityId,
          reason: 'rotate',
          actorUserId: null,
          diff,
          idempotencyKey: key,
        }),
      );
    }
    expect(await prisma.changeLog.count({ where: { entityId } })).toBe(2);
  });
});
