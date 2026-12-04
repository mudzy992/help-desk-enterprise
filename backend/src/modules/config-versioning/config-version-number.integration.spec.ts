import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { createConfigVersionRow } from './create-config-version-row';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';

/*
  W3.32 (`BA-config-versioning-08`) against a real PostgreSQL, with two connections.

  The unit spec proves the statement order; only the database can prove the property:
  two creators running **at the same time** get two different numbers instead of one
  `P2002` and a 500. The number is chosen under `pg_advisory_xact_lock`, so the second
  creator waits for the first transaction and reads the maximum it just committed.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const stamp = `${Date.now()}-${process.pid}`;

const snapshot = createConfigSnapshotFixture();

describeIfDatabase('config version numbering (W3.32)', () => {
  jest.setTimeout(120_000);
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  const createdIds: string[] = [];

  beforeAll(() => {
    clientA = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    clientB = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    if (createdIds.length > 0) {
      await clientA.configVersion.deleteMany({ where: { id: { in: createdIds } } });
    }
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  it('gives two simultaneous creators two different numbers', async () => {
    const create = (client: PrismaClient) =>
      client.$transaction((transaction) =>
        createConfigVersionRow(transaction, {
          snapshot,
          releaseNotes: `W3.32 ${stamp}`,
          createdByUserId: null,
        }),
      );

    const [first, second] = await Promise.all([create(clientA), create(clientB)]);
    createdIds.push(first.id, second.id);

    expect(new Set([first.version, second.version]).size).toBe(2);
    // Consecutive, not merely different: the lock serialises them, so no gap.
    expect(Math.abs(first.version - second.version)).toBe(1);
  });

  it('still refuses a number the unique index already holds', async () => {
    // The last line of defence is the column itself, for a writer that never takes
    // the lock (psql, an older deployment mid-rollout).
    const taken = await clientA.configVersion.findFirst({
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    await expect(
      clientB.configVersion.create({
        data: {
          version: taken?.version ?? 1,
          status: 'DRAFT',
          snapshot,
          releaseNotes: `W3.32 duplicate ${stamp}`,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});
