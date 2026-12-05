import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import {
  bumpSettingsRevision,
  readSettingsRevision,
  settingsRevisionNumber,
} from '../settings/settings-revision';
import {
  configurationInvalidationNamespace,
  scheduleConfigurationInvalidation,
} from './configuration-invalidation';
import { ConfigurationInvalidationDispatcher } from './configuration-invalidation.dispatcher';

/*
 * W3.69 (`BA-config-versioning-17`), against a real database.
 *
 * The claim this package makes is not "a Redis publish happens": it is that the notice
 * an activation owes is **part of the activation**, so it cannot be lost by a crash, a
 * restart or a broker outage - and that a replica that receives it converges on the
 * revision the database actually holds. The unit specs pin the shapes; this one pins the
 * two facts that only a database can show: the row disappears with a rolled-back apply,
 * and a committed row survives long enough for a *different* instance to pick it up.
 */

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('configuration invalidation after an apply (W3.69)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let producer: CacheInvalidationService;
  const topic = `cache.invalidate.${configurationInvalidationNamespace}`;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    producer = new CacheInvalidationService(new TransactionalOutboxService(prisma as never));
  });

  beforeEach(async () => {
    // A configuration apply is the only writer of this topic, and one test must not
    // inherit another's deliveries.
    await prisma.outboxMessage.deleteMany({ where: { topic } });
  });

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { topic } });
    await prisma.$disconnect();
  });

  it('rolls the notice back with the apply it belongs to', async () => {
    const revisionBefore = await readSettingsRevision(prisma);

    await expect(
      prisma.$transaction(async (transaction) => {
        const revision = settingsRevisionNumber(await bumpSettingsRevision(transaction));
        await scheduleConfigurationInvalidation(transaction, {
          cacheInvalidation: producer,
          revision,
          domains: ['settings'],
        });
        throw new Error('apply failed after the notice was scheduled');
      }),
    ).rejects.toThrow('apply failed after the notice was scheduled');

    expect(await prisma.outboxMessage.count({ where: { topic } })).toBe(0);
    expect(await readSettingsRevision(prisma)).toEqual(revisionBefore);
  });

  it('keeps the notice of a committed apply for another instance to deliver', async () => {
    const committed = await prisma.$transaction(async (transaction) => {
      const revision = settingsRevisionNumber(await bumpSettingsRevision(transaction));
      await scheduleConfigurationInvalidation(transaction, {
        cacheInvalidation: producer,
        revision,
        domains: ['routing', 'sla'],
      });
      return revision;
    });

    const pending = await prisma.outboxMessage.count({
      where: { topic, status: 'PENDING' },
    });
    expect(pending).toBe(1);

    /*
      The replica is a *second* `CacheInvalidationService` over the same database, which
      is what a second API instance is. It claims the row, and the dispatcher reads the
      revision itself instead of trusting the payload - the fallback that makes a retry
      after a later activation converge on the newer generation.
    */
    const replica = new CacheInvalidationService(
      new TransactionalOutboxService(prisma as never),
    );
    const dispatcher = new ConfigurationInvalidationDispatcher(
      replica,
      prisma as never,
      undefined,
    );

    await expect(dispatcher.dispatchOne()).resolves.toBe('succeeded');

    expect(
      await prisma.outboxMessage.count({ where: { topic, status: 'SUCCEEDED' } }),
    ).toBe(1);
    expect(await readSettingsRevision(prisma)).toBeGreaterThanOrEqual(BigInt(committed));
    await expect(dispatcher.dispatchOne()).resolves.toBe('idle');
  });

  it('parks a notice whose broker call fails for retry instead of losing it', async () => {
    await prisma.$transaction(async (transaction) => {
      const revision = settingsRevisionNumber(await bumpSettingsRevision(transaction));
      await scheduleConfigurationInvalidation(transaction, {
        cacheInvalidation: producer,
        revision,
        domains: ['catalog'],
      });
    });

    const replica = new CacheInvalidationService(
      new TransactionalOutboxService(prisma as never),
    );
    // A replica with a broker that answers but whose publish fails is the production
    // shape of "Redis is down": the dispatcher must throw so the outbox retries.
    const failingBroker = {
      status: 'reconnecting',
      publish: async () => 0,
    } as never;
    const dispatcher = new ConfigurationInvalidationDispatcher(
      replica,
      prisma as never,
      failingBroker,
    );

    // `CacheInvalidationService` converts the handler's rejection into `retry`, which is
    // exactly the behaviour that keeps the notice alive: the row stays `PENDING` with a
    // backoff instead of being marked delivered.
    await expect(dispatcher.dispatchOne()).resolves.toBe('retry');
    expect(
      await prisma.outboxMessage.count({ where: { topic, status: 'PENDING' } }),
    ).toBe(1);
  });

  it('never writes a notice for a caller without an invalidation owner', async () => {
    // The CLI and the scripts apply configuration without a Nest container. They must
    // still apply it - the caches expire - and they must not leave a half-configured row.
    await expect(
      prisma.$transaction((transaction) =>
        scheduleConfigurationInvalidation(transaction, {
          revision: 5,
          domains: ['settings'],
        }),
      ),
    ).resolves.toEqual({ scheduled: false });
    expect(await prisma.outboxMessage.count({ where: { topic } })).toBe(0);
  });
});
