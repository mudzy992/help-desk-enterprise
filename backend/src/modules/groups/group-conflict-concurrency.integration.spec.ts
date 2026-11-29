import { PrismaPg } from '@prisma/adapter-pg';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { addGroupMember } from './add-group-member';
import { createGroup } from './create-group';
import { GroupsError } from './groups.error';
import { mapGroupsError } from './map-groups-error';
import { removeGroupMember } from './remove-group-member';

/**
 * W2.41 (`BA-groups-06`) — the finding, end to end on a real PostgreSQL.
 *
 * Acceptance: „konkurentna matrica vraća determinističke 2xx/409 rezultate bez
 * 500 i bez duplog audita.“
 *
 * The unit suites prove the translation and the retry against fakes. This file
 * proves that the **actual** transactions interleave the way the fake assumes:
 * four `createGroup` calls run at once against the same name, and two callers add
 * or remove the same membership at once. Every outcome has to be a domain answer
 * (`GroupsError` / mapped `HttpException`), never an unhandled Prisma code.
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

/** `mapGroupsError` returns the HTTP exception for a known conflict and rethrows otherwise. */
const mappedOrNull = (error: unknown) => {
  try {
    return mapGroupsError(error);
  } catch {
    return null;
  }
};

describeIfDatabase('group conflicts under real concurrency (integration)', () => {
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
        name: `IT concurrency ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=it-concurrency-${suffix},DC=e2e,DC=test`,
        ouPath: `/it-concurrency-${suffix}`,
      },
      select: { id: true },
    });
    organizationalUnitId = unit.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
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

  async function newUser(label: string): Promise<string> {
    const user = await database().user.create({
      data: { email: `concurrency-${label}-${suffix}@example.invalid`, displayName: `Concurrency ${label}` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  }

  it('lets four simultaneous same-name creates end as 2xx, never as a raw Prisma error', async () => {
    const name = `Concurrency race ${suffix}`;
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        createGroup(database() as unknown as PrismaService, {
          name,
          organizationalUnitId,
        }),
      ),
    );

    const created = results
      .filter((entry): entry is PromiseFulfilledResult<Awaited<ReturnType<typeof createGroup>>> =>
        entry.status === 'fulfilled',
      )
      .map((entry) => entry.value);
    for (const group of created) groupIds.push(group.id);

    expect(created.length).toBeGreaterThan(0);
    // Unique keys: the retry has to recompute, not reuse the slug that lost.
    expect(new Set(created.map((group) => group.key)).size).toBe(created.length);

    for (const entry of results) {
      if (entry.status === 'fulfilled') continue;
      // A loser either ends as the domain conflict (retry exhausted) or as the raw
      // `Group_key_key` violation — and that one **must** map to 409, which is the
      // whole point of the package. A 500 here means an index slipped through.
      const error = entry.reason as { readonly code?: unknown };
      const isDomain = error instanceof GroupsError;
      if (isDomain) expect((error as GroupsError).code).toBe('DUPLICATE_KEY');
      else expect(error.code).toBe('P2002');
      expect(mappedOrNull(error)).toBeInstanceOf(ConflictException);
      expect((mappedOrNull(error) as ConflictException).getResponse()).toMatchObject({
        code: 'DUPLICATE_KEY',
      });
    }

    expect(await database().group.count({ where: { organizationalUnitId, name } })).toBe(
      created.length,
    );
  });

  it('lets two simultaneous member adds end as one membership and one domain conflict', async () => {
    const group = await createGroup(database() as unknown as PrismaService, {
      name: `Concurrency members ${suffix}`,
      organizationalUnitId,
    });
    groupIds.push(group.id);
    const userId = await newUser('member');

    const results = await Promise.allSettled([
      addGroupMember(database() as unknown as PrismaService, group.id, userId),
      addGroupMember(database() as unknown as PrismaService, group.id, userId),
    ]);
    const failures = results.filter((entry) => entry.status === 'rejected');
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(failures).toHaveLength(1);

    const conflict = (failures[0] as PromiseRejectedResult).reason;
    // The loser sees the raw `GroupMember_groupId_userId_key` violation (or the
    // domain error when it lost the pre-flight race); both map to the same 409.
    const http = mappedOrNull(conflict);
    expect(http).toBeInstanceOf(ConflictException);
    expect(http?.getStatus()).toBe(409);
    expect(http?.getResponse()).toMatchObject({ code: 'MEMBER_ALREADY_EXISTS' });

    expect(
      await database().groupMember.count({ where: { groupId: group.id, userId } }),
    ).toBe(1);
    // One audit row for the committed add: the loser rolled back before writing.
    const audits = await database().auditLog.count({
      where: { action: 'group.member_added', entityId: group.id },
    });
    expect(audits).toBe(1);
  });

  it('lets two simultaneous removals end as 404 for the loser, not as a raw P2025', async () => {
    const group = await createGroup(database() as unknown as PrismaService, {
      name: `Concurrency removals ${suffix}`,
      organizationalUnitId,
    });
    groupIds.push(group.id);
    const userId = await newUser('removal');
    await database().groupMember.create({ data: { groupId: group.id, userId } });

    const results = await Promise.allSettled([
      removeGroupMember(database() as unknown as PrismaService, group.id, userId),
      removeGroupMember(database() as unknown as PrismaService, group.id, userId),
    ]);
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    const failure = results.find((entry) => entry.status === 'rejected') as
      | PromiseRejectedResult
      | undefined;
    expect(failure).toBeDefined();
    const http = mappedOrNull(failure!.reason);
    expect(http).toBeInstanceOf(NotFoundException);
    expect(http?.getResponse()).toMatchObject({ code: 'MEMBER_NOT_FOUND' });
    expect(
      await database().groupMember.count({ where: { groupId: group.id, userId } }),
    ).toBe(0);
  });
});
