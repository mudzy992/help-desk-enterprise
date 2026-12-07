import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { buildChangeLogDiff } from './build-change-log-diff';
import { changeLogActions, changeLogEntityTypes } from './change-log.constants';
import { recordChangeLog } from './record-change-log';
import { withChangeLog } from './change-log-transaction';
import { listChangeLogs } from './list-change-logs';
import { deleteChangeLogRows } from './delete-change-log-rows';
import { preserveChangeLogActorSubject } from './preserve-change-log-actor';
import { verifyChangeLogChain } from './verify-change-log-chain';

/*
  W3.73 (`BA-clog-09`) against a real PostgreSQL.

  Two claims cannot be proven with a double, because both are about time: a rename
  must not reach rows that were written before it, and a delete must not take the
  attribution with it. Here the account is actually renamed and actually deleted,
  and the rows are read back through the same helper the product uses.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('change log actor snapshot (W3.73)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  const stamp = Date.now();

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await deleteChangeLogRows(prisma as never, { where: { entityId: { startsWith: `actor-${stamp}` } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `@actor-${stamp}.example` } } });
    await prisma.$disconnect();
  });

  const createUser = async (suffix: string, displayName: string) =>
    prisma.user.create({
      data: {
        email: `${suffix}@actor-${stamp}.example`,
        displayName,
      },
      select: { id: true, displayName: true },
    });

  const writeRow = async (actorUserId: string | null, entityId: string) =>
    withChangeLog(prisma, async (transaction) => {
      await recordChangeLog(transaction, {
        entityType: changeLogEntityTypes.setting,
        entityId,
        reason: 'mode changed',
        diff: buildChangeLogDiff({
          action: changeLogActions.update,
          resourceType: changeLogEntityTypes.setting,
          resourceId: entityId,
          before: { value: 'local' },
          after: { value: 'entra_ad' },
        }),
        actorUserId,
      });
    });

  it('keeps the name of the day the change happened when the account is renamed', async () => {
    const user = await createUser('renamed', 'Amra Hodžić');
    await writeRow(user.id, `actor-${stamp}-renamed`);

    await prisma.user.update({ where: { id: user.id }, data: { displayName: 'Amra H.' } });

    const [entry] = await listChangeLogs(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId: `actor-${stamp}-renamed`,
    });
    const stored = await prisma.changeLog.findFirstOrThrow({
      where: { entityId: `actor-${stamp}-renamed` },
    });

    // The rename is a fact about today, not about the row.
    expect(stored.actorLabel).toBe('Amra Hodžić');
    expect(entry).toMatchObject({
      actorDisplayName: 'Amra Hodžić',
      actorType: 'user',
      actorSubject: user.id,
      actorDeleted: false,
    });
  });

  it('keeps the actor when the account is deleted, and says it was deleted', async () => {
    const user = await createUser('deleted', 'Emir Selimović');
    const entityId = `actor-${stamp}-deleted`;
    await writeRow(user.id, entityId);
    const before = await prisma.changeLog.findFirstOrThrow({ where: { entityId } });

    // The foreign key is the live link; the delete clears it and must not clear the row.
    await prisma.user.delete({ where: { id: user.id } });

    const after = await prisma.changeLog.findFirstOrThrow({ where: { entityId } });
    const [entry] = await listChangeLogs(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId,
    });

    expect(after.actorUserId).toBeNull();
    expect(after.actorSubject).toBe(user.id);
    expect(after.actorLabel).toBe('Emir Selimović');
    expect(entry).toMatchObject({
      actorUserId: null,
      actorSubject: user.id,
      actorDisplayName: 'Emir Selimović',
      actorDeleted: true,
    });
    // The chain still verifies: attribution survived, nothing was rewritten.
    expect(before.hash).toBe(after.hash);
  });

  it('copies the id of a row that predates the snapshot before the account goes', async () => {
    const user = await createUser('legacy', 'Lejla Begić');
    const entityId = `actor-${stamp}-legacy`;
    // A row shaped like one written before W3.73: FK only, no snapshot, no hash.
    await prisma.changeLog.create({
      data: {
        entityType: changeLogEntityTypes.setting,
        entityId,
        reason: 'mode changed',
        diff: { action: 'update' },
        actorUserId: user.id,
      },
    });

    const copied = await preserveChangeLogActorSubject(
      prisma as never,
      user.id,
      'integration test: legacy actor copy',
    );
    await prisma.user.delete({ where: { id: user.id } });

    const after = await prisma.changeLog.findFirstOrThrow({ where: { entityId } });
    const [entry] = await listChangeLogs(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId,
    });

    expect(copied).toBeGreaterThanOrEqual(1);
    expect(after.actorSubject).toBe(user.id);
    // No name is invented at deletion time: the label was never captured.
    expect(after.actorLabel).toBeNull();
    expect(entry).toMatchObject({ actorSubject: user.id, actorDeleted: true, actorDisplayName: null });
  });

  it('writes the actor into the chain, so the log still verifies', async () => {
    const rows = await prisma.changeLog.findMany({
      where: { entityId: { startsWith: `actor-${stamp}` } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        entityType: true,
        entityId: true,
        reason: true,
        actorUserId: true,
        actorType: true,
        actorSubject: true,
        actorLabel: true,
        diff: true,
        createdAt: true,
        hashVersion: true,
        chainPartition: true,
        previousHash: true,
        hash: true,
        sealedAt: true,
      },
    });
    const hashed = rows.filter((row) => row.hash !== null);
    const first = hashed[0];

    /*
      The heads come from the first row's own link: this suite shares a database
      with the other change-log specs, so "the partition starts at the genesis
      digest" is not something this test may assume. What it does assert is the
      part W3.73 added — the two rows we wrote are v2 links whose hashes cover the
      actor snapshot, and the copied legacy row is reported as legacy, not as
      verification.
    */
    const result = verifyChangeLogChain({
      records: rows.map((row) => ({ ...row, diff: row.diff as never })),
      start: { partitionHeads: { [first.chainPartition]: first.previousHash as string } },
    });

    expect(result).toMatchObject({ ok: true, checked: 2, legacy: 1 });
    expect(rows.filter((row) => row.hash === null).every((row) => row.hashVersion === 0)).toBe(true);
    expect(hashed.every((row) => row.hashVersion === 2)).toBe(true);
  });
});
