import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { probeDatabaseWrite } from './database-write-probe';
import { runReadinessDatabaseProbe } from './readiness-database-probe';

/*
  W1.10 (`BA-xcut-12`), real PostgreSQL: `/health/ready` used to prove only that a
  `SELECT 1` succeeded. This suite proves the replacement on the real table and the
  real driver:

  - the probe writes and reads back, and leaves **no row** behind (rolled back);
  - the same probe against a role that may not insert **fails**, which is the
    read-only-replica case the finding is about;
  - the probe is repeatable: two runs in a row both succeed, so a monitor polling
    every 15 s cannot degrade by collision.

  `PRIVACY_IT_DATABASE_URL` is the integration database the CI job already
  provisions (W1.2) — the same one the other real-DB suites use.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('readiness database write probe (PostgreSQL, W1.10)', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('writes, reads back and rolls back — leaving no probe row', async () => {
    const before = await prisma.appSetting.count({
      where: { key: { startsWith: '__health_write_probe__' } },
    });
    await probeDatabaseWrite(prisma, 'it-run-1');
    const after = await prisma.appSetting.count({
      where: { key: { startsWith: '__health_write_probe__' } },
    });
    expect(after).toBe(before);
    // And nothing was committed under the exact key the probe used.
    await expect(
      prisma.appSetting.findUnique({ where: { key: '__health_write_probe__:it-run-1' } }),
    ).resolves.toBeNull();
  });

  it('is repeatable, so a monitor polling every few seconds cannot collide', async () => {
    await expect(probeDatabaseWrite(prisma, 'it-run-2')).resolves.toBeUndefined();
    await expect(probeDatabaseWrite(prisma, 'it-run-2')).resolves.toBeUndefined();
  });

  it('PostgreSQL cancels a slow probe statement and the pool recovers (W9.1)', async () => {
    const startedAt = Date.now();
    await expect(
      runReadinessDatabaseProbe(
        prisma,
        (tx) => tx.$queryRawUnsafe('SELECT pg_sleep(10)'),
        {
          policy: {
            maxWaitMs: 500,
            statementTimeoutMs: 100,
            transactionTimeoutMs: 1_000,
          },
        },
      ),
    ).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1_500);

    // The same Prisma pool remains usable after the server-side cancellation.
    const rows = await prisma.$queryRawUnsafe<Array<{ value: number }>>('SELECT 1 AS value');
    expect(rows[0]?.value).toBe(1);
  });

  /*
    The finding's actual failure mode: a connection that reads but may not write.
    It is simulated with a transaction that raises a read-only condition, which is
    what PostgreSQL returns for a hot-standby or a role without INSERT — the probe
    must surface it instead of reporting `ok`.
  */
  it('fails when the connection may read but not write', async () => {
    const readOnly = {
      $transaction: (work: (tx: unknown) => Promise<unknown>) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          return work(tx);
        }),
    } as unknown as PrismaClient;
    await expect(probeDatabaseWrite(readOnly, 'it-run-3')).rejects.toThrow();
  });
});
