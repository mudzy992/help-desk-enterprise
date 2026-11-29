import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import { addGroupMember } from './add-group-member';
import { createGroup } from './create-group';
import { GroupsError } from './groups.error';
import { GroupMembershipInvalidationDispatcher } from './group-membership-invalidation.dispatcher';
import {
  groupMembershipInvalidationKey,
  groupMembershipInvalidationNamespace,
} from './group-membership-invalidation';

/**
 * W2.43 (`BA-groups-08`) — the finding, end to end on a real PostgreSQL.
 *
 * Acceptance: „Redis/invalidator/event-bus fault ne ostavlja prethodno članstvo
 * efektivnim i proizvodi vidljiv retry/dead-letter signal.“
 *
 * The unit suites prove the contract against fakes (the key, the committed
 * revision, the throw on an unavailable Redis, the dead-letter on an unreadable
 * key). This file proves the part only a database can: the message is committed
 * **with** the membership row, a rejected write leaves no message behind, and a
 * delivery that cannot reach Redis leaves the row retryable and finally
 * dead-lettered instead of disappearing.
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

const topic = `cache.invalidate.${groupMembershipInvalidationNamespace}`;

describeIfDatabase('group membership invalidation is durable (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let organizationalUnitId = '';
  const groupIds: string[] = [];
  const userIds: string[] = [];
  const suffix = `${process.pid}-${Date.now()}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unit = await database().organizationalUnit.create({
      data: {
        name: `IT invalidation ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=it-invalidation-${suffix},DC=e2e,DC=test`,
        ouPath: `/it-invalidation-${suffix}`,
      },
      select: { id: true },
    });
    organizationalUnitId = unit.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    if (userIds.length > 0) {
      await db.outboxMessage.deleteMany({ where: { topic } });
    }
    if (groupIds.length > 0) await db.group.deleteMany({ where: { id: { in: groupIds } } });
    if (userIds.length > 0) await db.user.deleteMany({ where: { id: { in: userIds } } });
    if (organizationalUnitId !== '') {
      await db.organizationalUnit.delete({ where: { id: organizationalUnitId } });
    }
    await db.$disconnect();
  });

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  const cacheInvalidation = () =>
    new CacheInvalidationService(new TransactionalOutboxService(database() as unknown as PrismaService));

  async function newUser(label: string): Promise<string> {
    const user = await database().user.create({
      data: {
        email: `invalidation-${label}-${suffix}@example.invalid`,
        displayName: `Invalidation ${label}`,
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  }

  async function newGroup(label: string): Promise<string> {
    const group = await createGroup(database() as unknown as PrismaService, {
      name: `Invalidation ${label} ${suffix}`,
      organizationalUnitId,
    });
    groupIds.push(group.id);
    return group.id;
  }

  /** The rows this package schedules for one subject, newest first. */
  async function messagesFor(userId: string) {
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
        dedupeKey: true,
      },
    });
    const key = groupMembershipInvalidationKey(userId);
    return rows.filter((row) => {
      const payload = row.payload as { key?: unknown } | null;
      return payload !== null && typeof payload === 'object' && payload.key === key;
    });
  }

  it('commits one message per grant, carrying the version the write bumped', async () => {
    const groupId = await newGroup('grant');
    const userId = await newUser('grant');
    const before = await database().user.findUniqueOrThrow({
      where: { id: userId },
      select: { authzVersion: true },
    });

    await addGroupMember(
      database() as unknown as PrismaService,
      groupId,
      userId,
      async () => {},
      { actorUserId: null, requestId: null },
      cacheInvalidation(),
    );

    const after = await database().user.findUniqueOrThrow({
      where: { id: userId },
      select: { authzVersion: true },
    });
    expect(after.authzVersion).toBe(before.authzVersion + 1);

    const messages = await messagesFor(userId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      payload: {
        namespace: groupMembershipInvalidationNamespace,
        key: groupMembershipInvalidationKey(userId),
        revision: after.authzVersion,
      },
    });
  });

  it('leaves no message behind when the membership change is rejected', async () => {
    const groupId = await newGroup('rejected');
    const userId = await newUser('rejected');
    const cache = cacheInvalidation();
    await database().groupMember.create({ data: { groupId, userId } });

    await expect(
      addGroupMember(
        database() as unknown as PrismaService,
        groupId,
        userId,
        async () => {},
        { actorUserId: null, requestId: null },
        cache,
      ),
    ).rejects.toBeInstanceOf(GroupsError);

    // The pre-flight check rejected before the transaction, so nothing was scheduled.
    expect(await messagesFor(userId)).toHaveLength(0);
  });

  it('keeps a failed delivery retryable and finally dead-letters it', async () => {
    const groupId = await newGroup('retry');
    const userId = await newUser('retry');
    await addGroupMember(
      database() as unknown as PrismaService,
      groupId,
      userId,
      async () => {},
      { actorUserId: null, requestId: null },
      cacheInvalidation(),
    );

    /*
      `dispatchOne` claims the **oldest** message of the topic, and the other tests in
      this file left theirs pending. Park them so this delivery is about our row.
    */
    const [ours] = await messagesFor(userId);
    await database().outboxMessage.updateMany({
      where: { topic, id: { not: ours.id }, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'SUCCEEDED', completedAt: new Date() },
    });

    const unreachableRedis = {
      publishCommittedUserInvalidation: jest.fn(async () => {
        throw new Error('redis_down');
      }),
    };
    const dispatcher = new GroupMembershipInvalidationDispatcher(
      cacheInvalidation(),
      unreachableRedis as never,
      database() as unknown as PrismaService,
    );

    await expect(dispatcher.dispatchOne()).resolves.toBe('retry');
    const [retrying] = await messagesFor(userId);
    expect(retrying).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(retrying.lastError).toContain('redis_down');
    expect(new Date(retrying.nextAttemptAt).getTime()).toBeGreaterThan(Date.now());
    expect(unreachableRedis.publishCommittedUserInvalidation).toHaveBeenCalledWith(
      userId,
      expect.any(Number),
    );

    // Exhaust the budget the way 20 failed attempts would, then deliver once more.
    await database().outboxMessage.update({
      where: { id: retrying.id },
      data: { attempts: retrying.maxAttempts - 1, nextAttemptAt: new Date(0) },
    });
    await expect(dispatcher.dispatchOne()).resolves.toBe('dead-letter');

    const [dead] = await messagesFor(userId);
    expect(dead).toMatchObject({ status: 'DEAD_LETTER', attempts: retrying.maxAttempts });
    // The visible signal an operator acts on: the row stays, with why it failed.
    expect(dead.lastError).toContain('redis_down');
  });
});
