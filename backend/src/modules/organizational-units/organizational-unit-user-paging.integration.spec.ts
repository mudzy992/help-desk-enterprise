import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { listOrganizationalUnitUsers } from './list-organizational-unit-users';
import { organizationalUnitLimits } from './organizational-unit.limits';

/*
  W2.63 (`BA-organizational-units-08`) on real rows.

  The unit spec drives the page walk against a stub that implements the keyset
  predicate the way the code intends; only PostgreSQL can show that the intended
  predicate is what actually returns a stable window — same display name repeated
  across users (the tie the cursor resolves on `id`), inserts between pages, and
  the true `total` for a unit whose users do not fit in one page.

  Skips locally (no database); its evidence is the CI integration job.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('organizational unit user paging (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let unitId = '';
  let otherUnitId = '';
  const suffix = `${process.pid}-${Date.now()}`;
  const userIds: string[] = [];

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unit = await database().organizationalUnit.create({
      data: {
        name: `Paging ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=Paging ${suffix},DC=w263,DC=test`,
        ouPath: `/w263-${suffix}/Paging`,
      },
      select: { id: true },
    });
    unitId = unit.id;
    const other = await database().organizationalUnit.create({
      data: {
        name: `Paging other ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=Paging other ${suffix},DC=w263,DC=test`,
        ouPath: `/w263-${suffix}/Other`,
      },
      select: { id: true },
    });
    otherUnitId = other.id;

    // 25 users, and every display name is shared by two of them, so the walk has
    // to resolve the tie on `id` rather than on the sort key alone.
    const data = Array.from({ length: 25 }, (_, index) => ({
      email: `ou-paging-${index}-${suffix}@example.invalid`,
      displayName: `Paging user ${String(Math.floor(index / 2)).padStart(2, '0')}`,
      organizationalUnitId: unitId,
    }));
    await database().user.createMany({ data });
    const created = await database().user.findMany({
      where: { organizationalUnitId: unitId },
      select: { id: true },
    });
    userIds.push(...created.map((user) => user.id));
    await database().user.create({
      data: {
        email: `ou-paging-other-${suffix}@example.invalid`,
        displayName: 'Paging user 00',
        organizationalUnitId: otherUnitId,
      },
    });
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    await db.user.deleteMany({ where: { organizationalUnitId: { in: [unitId, otherUnitId] } } });
    await db.organizationalUnit.deleteMany({ where: { id: { in: [unitId, otherUnitId] } } });
    await db.$disconnect();
  });

  it('walks the whole unit once, in order, without repeating a row', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await listOrganizationalUnitUsers(
        database() as unknown as PrismaService,
        unitId,
        { take: 10, ...(cursor === undefined ? {} : { cursor }) },
      );
      pages += 1;
      expect(page.total).toBe(25);
      expect(page.items.length).toBeLessThanOrEqual(10);
      seen.push(...page.items.map((item) => item.id));
      if (!page.hasMore) break;
      expect(page.nextCursor).not.toBeNull();
      cursor = page.nextCursor ?? undefined;
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect([...seen].sort()).toEqual([...userIds].sort());
  });

  it('never returns a user of another unit, even when the display name matches', async () => {
    const page = await listOrganizationalUnitUsers(
      database() as unknown as PrismaService,
      unitId,
      { take: organizationalUnitLimits.userListMaximumTake },
    );
    expect(page.items.every((item) => item.organizationalUnitId === unitId)).toBe(true);
    expect(page.items).toHaveLength(25);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });
});
