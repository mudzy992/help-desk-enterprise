import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { buildChangeLogDiff } from './build-change-log-diff';
import { parsePersistedChangeLogDiff } from './parse-persisted-change-log-diff';
import {
  changeLogActions,
  changeLogEntityTypes,
  changeLogErrorCodes,
} from './change-log.constants';
import { recordChangeLog } from './record-change-log';
import { withChangeLog } from './change-log-transaction';
import { deleteChangeLogRows } from '../../modules/change-log/delete-change-log-rows';

/*
  W3.19 (`BA-clog-03`) against a real PostgreSQL.

  The unit specs prove that the recorder refuses a contradictory row; this one
  proves the two halves of the storage story: the constraint migration refuses a
  blank reason even when the recorder is bypassed, and a refused row leaves no
  trace behind.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('change log row invariants (W3.19)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const stamp = Date.now();
  const marker = `clog-w319-${stamp}`;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await deleteChangeLogRows(prisma, { where: { entityId: { startsWith: marker } } });
    await prisma.$disconnect();
  });

  const diffFor = () => ({
    ...buildChangeLogDiff({
      action: changeLogActions.update,
      resourceType: changeLogEntityTypes.setting,
      resourceId: marker,
      before: { value: 'local' },
      after: { value: 'entra_ad' },
    }),
  });

  it('refuses a blank reason at the database level, not only in the recorder', async () => {
    await expect(
      prisma.changeLog.create({
        data: {
          entityType: changeLogEntityTypes.setting,
          entityId: marker,
          reason: '   ',
          diff: diffFor() as never,
          actorUserId: null,
        },
      }),
    ).rejects.toThrow(/ChangeLog_reason_not_blank/);
    expect(await prisma.changeLog.count({ where: { entityId: marker } })).toBe(0);
  });

  it('refuses a row without a subject at the database level', async () => {
    await expect(
      prisma.changeLog.create({
        data: {
          entityType: '',
          entityId: marker,
          reason: 'bypassing the recorder',
          diff: diffFor() as never,
          actorUserId: null,
        },
      }),
    ).rejects.toThrow(/ChangeLog_entity_type_not_blank/);
  });

  it('writes nothing at all when the recorder refuses the row', async () => {
    await expect(
      withChangeLog(prisma, async (transaction) => {
        await recordChangeLog(transaction, {
          entityType: changeLogEntityTypes.setting,
          entityId: `${marker}-mismatch`,
          reason: 'resource says otherwise',
          actorUserId: null,
          diff: diffFor(),
        });
      }),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.resourceMismatch });
    expect(
      await prisma.changeLog.count({ where: { entityId: { startsWith: marker } } }),
    ).toBe(0);
  });

  it('never stores a secret-shaped value, only the marker and the path', async () => {
    const entityId = `${marker}-secret`;
    await withChangeLog(prisma, async (transaction) => {
      await recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId,
        reason: 'Rotate credentials',
        actorUserId: null,
        diff: buildChangeLogDiff({
          action: changeLogActions.update,
          resourceType: changeLogEntityTypes.setting,
          resourceId: entityId,
          before: { apiKey: 'old-plaintext-key' },
          after: { apiKey: 'new-plaintext-key' },
        }),
      });
    });
    const row = await prisma.changeLog.findFirstOrThrow({ where: { entityId } });
    const serialized = JSON.stringify(row.diff);
    expect(serialized).not.toContain('plaintext-key');
    expect(serialized).toContain('[REDACTED]');
    expect(row.diff).toMatchObject({ redactedPaths: ['/apiKey'] });
  });

  it('stores the normalised reason of a consistent row', async () => {
    await withChangeLog(prisma, async (transaction) => {
      await recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId: marker,
        reason: '  Switch provider  ',
        actorUserId: null,
        diff: diffFor(),
      });
    });
    const row = await prisma.changeLog.findFirstOrThrow({ where: { entityId: marker } });
    expect(row.reason).toBe('Switch provider');
    // W3.77 (`BA-clog-13`): the row stores the path; a reader resolves the values
    // out of the snapshots the same row keeps.
    expect(row.diff).toMatchObject({ changes: [{ op: 'replace', path: '/value' }] });
    expect(
      parsePersistedChangeLogDiff(row.diff, {
        entityType: changeLogEntityTypes.setting,
        entityId: marker,
      }).diff?.changes,
    ).toEqual([{ op: 'replace', path: '/value', before: 'local', after: 'entra_ad' }]);
  });
});
