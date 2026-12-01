import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { getGroup } from './get-group';
import { listGroupMembers } from './list-group-members';
import { listGroups } from './list-groups';
import type { GroupListScope } from './resolve-group-list-scope';

/**
 * W2.61 (`BA-groups-09`) — the finding, against real PostgreSQL.
 *
 * The unit specs prove the contract against a double that imitates keyset
 * pagination; this file proves the part only the database can answer:
 *
 * - the ordering key really is `(ouPath, name, id)` across a **join**, and the
 *   keyset predicate resumes exactly where the previous page stopped;
 * - `total` is the scoped count, so a page and its total cannot disagree;
 * - a scope expressed as unit ids never reads a row outside it;
 * - the detail response is bounded to a preview while the members read walks
 *   the group once, without repeats.
 *
 * Acceptance: „veliki fixture ima bounded query/response, stabilne stranice i
 * nikad ne materijalizuje nedostupne grupe u aplikacijskom rezultatu."
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

const groupCount = 64;
const memberCount = 55;

describeIfDatabase('group list pagination (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  const suffix = `${process.pid}-${Date.now()}`;
  const unitIds: string[] = [];
  const groupIds: string[] = [];
  const userIds: string[] = [];
  let bigGroupId = '';

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  async function createUnit(label: string) {
    const unit = await database().organizationalUnit.create({
      data: {
        name: `Groups ${label} ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=groups-${label}-${suffix},DC=e2e,DC=test`,
        ouPath: `/groups-${label}-${suffix}`,
      },
      select: { id: true },
    });
    unitIds.push(unit.id);
    return unit.id;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unitA = await createUnit('a');
    const unitB = await createUnit('b');
    /*
      Names collide across units on purpose (`Group 05` exists in both): the tie
      between two equal names has to be broken by something stable, and the
      cursor has to resume after the right one.
    */
    const rows = Array.from({ length: groupCount }, (_, index) => ({
      name: `Group ${String(index % 32).padStart(2, '0')}`,
      key: `it-groups-${suffix}-${index}`,
      organizationalUnitId: index % 2 === 0 ? unitA : unitB,
    }));
    const created = await database().group.createManyAndReturn({
      data: rows,
      select: { id: true },
    });
    groupIds.push(...created.map((group) => group.id));

    const bigGroup = await database().group.create({
      data: {
        name: 'Big group',
        key: `it-groups-big-${suffix}`,
        organizationalUnitId: unitA,
      },
      select: { id: true },
    });
    bigGroupId = bigGroup.id;
    groupIds.push(bigGroup.id);
    const members = await database().user.createManyAndReturn({
      data: Array.from({ length: memberCount }, (_, index) => ({
        email: `it-group-member-${index}-${suffix}@example.invalid`,
        displayName: `Member ${index}`,
      })),
      select: { id: true },
    });
    userIds.push(...members.map((user) => user.id));
    await database().groupMember.createMany({
      data: members.map((user) => ({ groupId: bigGroupId, userId: user.id })),
    });
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    if (groupIds.length > 0) await db.group.deleteMany({ where: { id: { in: groupIds } } });
    if (userIds.length > 0) await db.user.deleteMany({ where: { id: { in: userIds } } });
    if (unitIds.length > 0) await db.organizationalUnit.deleteMany({ where: { id: { in: unitIds } } });
    await db.$disconnect();
  });

  /** Every group of this run, in the order the screen shows them. */
  function allScope(): GroupListScope {
    return { unrestricted: false, organizationalUnitIds: [...unitIds] };
  }

  it('walks every group exactly once, in database order, with a stable total', async () => {
    const scope = allScope();
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = -1;
    for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
      const page = await listGroups(database() as unknown as PrismaService, { take: 7, cursor }, scope);
      if (total === -1) total = page.total;
      // The page never exceeds what was asked for, whatever the table holds.
      expect(page.items.length).toBeLessThanOrEqual(7);
      expect(page.total).toBe(total);
      seen.push(...page.items.map((item) => item.id));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
      expect(cursor).not.toBeUndefined();
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(total).toBeGreaterThanOrEqual(groupCount);
  });

  it('orders by unit path, then name, then id', async () => {
    const page = await listGroups(
      database() as unknown as PrismaService,
      { take: groupCount + 2 },
      allScope(),
    );
    const keys = page.items.map((item) => ({
      path: item.organizationalUnitPath,
      name: item.name,
      id: item.id,
    }));
    const sorted = [...keys].sort((left, right) => {
      const byPath = left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
      if (byPath !== 0) return byPath;
      const byName = left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
      return byName !== 0 ? byName : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    expect(keys).toEqual(sorted);
  });

  it('never reads a group outside the scope and counts only what it may see', async () => {
    const unitA = unitIds[0]!;
    const unitB = unitIds[1]!;

    const scoped = await listGroups(
      database() as unknown as PrismaService,
      { take: 5 },
      { unrestricted: false, organizationalUnitIds: [unitA] },
    );
    const everything = await listGroups(
      database() as unknown as PrismaService,
      { take: 5 },
      { unrestricted: true, organizationalUnitIds: null },
    );

    expect(scoped.total).toBeLessThan(everything.total);
    expect(scoped.items.every((item) => item.organizationalUnitId === unitA)).toBe(true);

    const empty = await listGroups(
      database() as unknown as PrismaService,
      { take: 5 },
      { unrestricted: false, organizationalUnitIds: [unitB] },
    ).then((page) => page.items.filter((item) => item.organizationalUnitId === unitB));
    expect(empty.length).toBe(5);
  });

  it('stops a page at the requested unit and keeps the total of that filter', async () => {
    const unitB = unitIds[1]!;
    const page = await listGroups(
      database() as unknown as PrismaService,
      { organizationalUnitId: unitB, take: 3 },
      allScope(),
    );
    expect(page.items.every((item) => item.organizationalUnitId === unitB)).toBe(true);
    expect(page.total).toBeGreaterThan(3);
  });

  it('carries only a bounded member preview in the detail, with the true count', async () => {
    const group = await getGroup(database() as unknown as PrismaService, bigGroupId);
    expect(group.memberCount).toBe(memberCount);
    expect(group.members).toHaveLength(50);
    expect(group.members[0]?.createdAt <= group.members.at(-1)!.createdAt).toBe(true);
  });

  it('pages the members of a group exactly once each', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = -1;
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const page = await listGroupMembers(
        database() as unknown as PrismaService,
        bigGroupId,
        { take: 20, cursor },
      );
      if (total === -1) total = page.total;
      expect(page.items.length).toBeLessThanOrEqual(20);
      seen.push(...page.items.map((item) => item.id));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    expect(total).toBe(memberCount);
    expect(seen).toHaveLength(memberCount);
    expect(new Set(seen).size).toBe(memberCount);
  });
});
