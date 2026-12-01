import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import {
  principalContextCacheKey,
  principalContextVersionKey,
} from '../../common/principal-context/principal-context.cache';
import { PrincipalContextLoader } from '../../common/principal-context/principal-context.loader';
import { assignUserOrganizationalUnit } from './assign-user-organizational-unit';
import { deleteOrganizationalUnit } from './delete-organizational-unit';
import { OrganizationalUnitPrincipalInvalidationDispatcher } from './organizational-unit-principal-invalidation.dispatcher';
import {
  organizationalUnitPrincipalInvalidationKey,
  organizationalUnitPrincipalInvalidationNamespace,
} from './organizational-unit-principal-invalidation';

/**
 * W2.60 (`BA-organizational-units-05`) — the finding, end to end on real PostgreSQL.
 *
 * Acceptance: „cache/Redis fault nakon mappinga ili deletea ne ostavlja stari
 * grant/policy efektivnim".
 *
 * The unit suites prove the contract against fakes (the key, the committed
 * revision, the dead-letter). This file proves what only a database can:
 *
 * - the `authzVersion` fence and the outbox row commit **with** the mapping or
 *   the delete, so a process that dies between commit and publish loses nothing;
 * - a Redis that refuses the tombstone leaves the message retryable and finally
 *   dead-lettered instead of disappearing;
 * - the cached principal context of the old unit is **not served** after the
 *   mapping — the loader compares the payload version with `User.authzVersion`
 *   on every hit, which is the part that holds even when no invalidation ever
 *   arrives.
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

const topic = `cache.invalidate.${organizationalUnitPrincipalInvalidationNamespace}`;

describeIfDatabase('organizational unit principal invalidation is durable (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let unitId = '';
  let roleId = '';
  let unitSeq = 0;
  const userIds: string[] = [];
  const suffix = `${process.pid}-${Date.now()}`;

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unit = await database().organizationalUnit.create({
      data: {
        name: `IT invalidation ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=ou-invalidation-${suffix},DC=e2e,DC=test`,
        ouPath: `/ou-invalidation-${suffix}`,
      },
      select: { id: true },
    });
    unitId = unit.id;
    const role = await database().role.upsert({
      where: { key: 'w260-integration' },
      update: {},
      create: { key: 'w260-integration', name: 'W2.60 integration' },
      select: { id: true },
    });
    roleId = role.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    await db.outboxMessage.deleteMany({ where: { topic } });
    if (userIds.length > 0) await db.user.deleteMany({ where: { id: { in: userIds } } });
    if (roleId !== '') await db.role.deleteMany({ where: { id: roleId } });
    if (unitId !== '') await db.organizationalUnit.deleteMany({ where: { id: unitId } });
    await db.$disconnect();
  });

  const cacheInvalidation = () =>
    new CacheInvalidationService(
      new TransactionalOutboxService(database() as unknown as PrismaService),
    );

  async function newUser(label: string) {
    const user = await database().user.create({
      data: {
        email: `ou-invalidation-${label}-${suffix}@example.invalid`,
        displayName: `OU invalidation ${label}`,
      },
      select: { id: true, authzVersion: true },
    });
    userIds.push(user.id);
    return user;
  }

  async function newUnit(label: string) {
    unitSeq += 1;
    const unique = `${label}-${unitSeq}-${suffix}`;
    const unit = await database().organizationalUnit.create({
      data: {
        name: `Inv ${unique}`,
        type: 'SECTOR',
        // W2.58: the DN key is case-insensitive and unique, so every helper unit
        // needs its own — two calls with the same label are two units.
        distinguishedName: `OU=ou-invalidation-${unique},DC=e2e,DC=test`,
        ouPath: `/ou-invalidation-${unique}`,
      },
      select: { id: true },
    });
    return unit.id;
  }

  /** The rows this package scheduled for one subject. */
  async function messagesFor(userId: string) {
    const key = organizationalUnitPrincipalInvalidationKey(userId);
    const rows = await database().outboxMessage.findMany({
      where: { topic },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        attempts: true,
        maxAttempts: true,
        lastError: true,
        nextAttemptAt: true,
        payload: true,
      },
    });
    return rows.filter((row) => {
      const payload = row.payload as { key?: unknown } | null;
      return payload !== null && typeof payload === 'object' && payload.key === key;
    });
  }

  it('commits the fence and the message with the mapping', async () => {
    const user = await newUser('mapping');
    const unit = await newUnit('mapping');

    await assignUserOrganizationalUnit(
      database() as unknown as PrismaService,
      { userId: user.id, organizationalUnitId: unit },
      { actorUserId: null, requestId: null },
      async () => undefined,
      cacheInvalidation(),
    );

    const after = await database().user.findUniqueOrThrow({
      where: { id: user.id },
      select: { authzVersion: true, organizationalUnitId: true },
    });
    expect(after.organizationalUnitId).toBe(unit);
    expect(after.authzVersion).toBe(user.authzVersion + 1);

    const messages = await messagesFor(user.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      payload: {
        namespace: organizationalUnitPrincipalInvalidationNamespace,
        key: organizationalUnitPrincipalInvalidationKey(user.id),
        revision: after.authzVersion,
      },
    });
  });

  it('writes nothing when the mapping does not move the user', async () => {
    const user = await newUser('noop');

    // Already unmapped: this is a no-op, so there is neither a fence nor a notice.
    await assignUserOrganizationalUnit(
      database() as unknown as PrismaService,
      { userId: user.id, organizationalUnitId: null },
      { actorUserId: null, requestId: null },
      async () => undefined,
      cacheInvalidation(),
    );

    const after = await database().user.findUniqueOrThrow({
      where: { id: user.id },
      select: { authzVersion: true },
    });
    expect(after.authzVersion).toBe(user.authzVersion);
    expect(await messagesFor(user.id)).toHaveLength(0);
  });

  it('fences every role holder whose assignment the delete cascades away', async () => {
    const user = await newUser('delete');
    const unit = await newUnit('delete');
    await database().userRole.create({
      data: { userId: user.id, roleId, organizationalUnitId: unit },
    });

    await deleteOrganizationalUnit(
      database() as unknown as PrismaService,
      unit,
      { actorUserId: null, requestId: null },
      async () => undefined,
      cacheInvalidation(),
    );

    const after = await database().user.findUniqueOrThrow({
      where: { id: user.id },
      select: { authzVersion: true },
    });
    expect(after.authzVersion).toBe(user.authzVersion + 1);
    const messages = await messagesFor(user.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      status: 'PENDING',
      payload: { revision: after.authzVersion },
    });
  });

  it('keeps a failed delivery retryable and finally dead-letters it', async () => {
    const user = await newUser('retry');
    const unit = await newUnit('retry');
    await assignUserOrganizationalUnit(
      database() as unknown as PrismaService,
      { userId: user.id, organizationalUnitId: unit },
      { actorUserId: null, requestId: null },
      async () => undefined,
      cacheInvalidation(),
    );

    /*
      `dispatchOne` claims the **oldest** message of the topic and the other tests
      left theirs pending; park them so this delivery is about our row.
    */
    const [ours] = await messagesFor(user.id);
    await database().outboxMessage.updateMany({
      where: { topic, id: { not: ours.id }, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'SUCCEEDED', completedAt: new Date() },
    });

    const unreachableRedis = {
      publishCommittedUserInvalidation: jest.fn(async () => {
        throw new Error('redis_down');
      }),
    };
    const dispatcher = new OrganizationalUnitPrincipalInvalidationDispatcher(
      cacheInvalidation(),
      unreachableRedis as never,
      database() as unknown as PrismaService,
    );

    await expect(dispatcher.dispatchOne()).resolves.toBe('retry');
    const [retrying] = await messagesFor(user.id);
    expect(retrying).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(retrying.lastError).toContain('redis_down');
    expect(new Date(retrying.nextAttemptAt).getTime()).toBeGreaterThan(Date.now());

    // Exhaust the budget the way the failing attempts would.
    await database().outboxMessage.update({
      where: { id: retrying.id },
      data: { attempts: retrying.maxAttempts - 1, nextAttemptAt: new Date(0) },
    });
    await expect(dispatcher.dispatchOne()).resolves.toBe('dead-letter');
    const [dead] = await messagesFor(user.id);
    expect(dead).toMatchObject({ status: 'DEAD_LETTER', attempts: retrying.maxAttempts });
  });

  it('never serves the cached context of the old unit after a mapping', async () => {
    const user = await newUser('cache');
    const unit = await newUnit('mapping');

    // A payload the loader could serve: correct shape, the version the user had.
    const cached = {
      subjectId: user.id,
      email: `ou-invalidation-cache-${suffix}@example.invalid`,
      displayName: 'OU invalidation cache',
      isActive: true,
      isLocalOnly: true,
      mustChangePassword: false,
      entraObjectId: null,
      roleKeys: [],
      groupIds: [],
      homeOrganizationalUnitId: null,
      assignments: [],
      authzVersion: user.authzVersion,
    };
    const store = new Map<string, string>([
      [principalContextVersionKey(user.id), String(user.authzVersion)],
      [principalContextCacheKey(user.id, user.authzVersion), JSON.stringify(cached)],
    ]);
    const redisStub = {
      status: 'ready',
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      },
      del: async (key: string) => store.delete(key),
      publish: async () => 0,
    };
    const loader = new PrincipalContextLoader(
      database() as unknown as PrismaService,
      redisStub as never,
    );

    /*
      No invalidator at all: this is the fault the finding is about — a Redis that
      is reachable but never told, or a provider that was simply not wired.
    */
    await assignUserOrganizationalUnit(
      database() as unknown as PrismaService,
      { userId: user.id, organizationalUnitId: unit },
      { actorUserId: null, requestId: null },
    );

    const context = await loader.load(user.id);

    expect(context).not.toBeNull();
    expect(context?.authzVersion).toBe(user.authzVersion + 1);
    // The stale payload said `null`; the answer must be the committed mapping.
    expect(context?.homeOrganizationalUnitId).toBe(unit);
  });
});
