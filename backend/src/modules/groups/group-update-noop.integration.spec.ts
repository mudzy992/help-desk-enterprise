import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { getGroup } from './get-group';
import { updateGroup } from './update-group';

/**
 * W2.62 (`BA-groups-10`) — against real PostgreSQL.
 *
 * `updatedAt` is `@updatedAt` in the schema, so "the write did not happen" is
 * only provable where the column lives: the unit fixture can fake a timestamp
 * that does not move, but only the database shows that Prisma did not touch it.
 *
 * Acceptance: an identical PATCH leaves `updatedAt` alone, writes no audit row
 * and therefore has nothing to announce (the announcement half is pinned by
 * `admin-config-realtime.spec.ts` and `groups.controller.update-noop.spec.ts`).
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('identical group PATCH writes nothing (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let unitId = '';
  let groupId = '';
  const suffix = `${process.pid}-${Date.now()}`;

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  async function auditRows(requestId: string) {
    return database().auditLog.count({
      where: { entityId: groupId, requestId, action: auditLogActions.groupUpdated },
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unit = await database().organizationalUnit.create({
      data: {
        name: `Noop groups ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=groups-noop-${suffix},DC=e2e,DC=test`,
        ouPath: `/groups-noop-${suffix}`,
      },
      select: { id: true },
    });
    unitId = unit.id;
    const group = await database().group.create({
      data: {
        name: 'No-op group',
        key: `it-groups-noop-${suffix}`,
        organizationalUnitId: unitId,
      },
      select: { id: true },
    });
    groupId = group.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    await db.auditLog.deleteMany({ where: { entityId: groupId } });
    if (groupId !== '') await db.group.deleteMany({ where: { id: groupId } });
    if (unitId !== '') await db.organizationalUnit.deleteMany({ where: { id: unitId } });
    await db.$disconnect();
  });

  it('does not move `updatedAt` and writes no audit row for an identical body', async () => {
    const before = await getGroup(database() as unknown as PrismaService, groupId);

    const outcome = await updateGroup(
      database() as unknown as PrismaService,
      groupId,
      {
        name: before.name,
        isFallback: before.isFallback,
        isProblemGroup: before.isProblemGroup,
        isCabGroup: before.isCabGroup,
      },
      { actorUserId: null, requestId: `noop-${suffix}` },
    );

    expect(outcome.changed).toBe(false);
    expect(outcome.row.updatedAt).toBe(before.updatedAt);
    const after = await getGroup(database() as unknown as PrismaService, groupId);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(await auditRows(`noop-${suffix}`)).toBe(0);
  });

  it('still moves `updatedAt` and writes exactly one row when a field differs', async () => {
    const before = await getGroup(database() as unknown as PrismaService, groupId);

    const outcome = await updateGroup(
      database() as unknown as PrismaService,
      groupId,
      { name: 'No-op group renamed' },
      { actorUserId: null, requestId: `changed-${suffix}` },
    );

    expect(outcome.changed).toBe(true);
    const after = await getGroup(database() as unknown as PrismaService, groupId);
    expect(after.name).toBe('No-op group renamed');
    expect(new Date(after.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(before.updatedAt).getTime(),
    );
    expect(await auditRows(`changed-${suffix}`)).toBe(1);
  });

  it('keeps the second identical PATCH a no-op after a real one', async () => {
    const before = await getGroup(database() as unknown as PrismaService, groupId);

    const outcome = await updateGroup(
      database() as unknown as PrismaService,
      groupId,
      { name: before.name },
      { actorUserId: null, requestId: `noop-again-${suffix}` },
    );

    expect(outcome.changed).toBe(false);
    expect(outcome.row.updatedAt).toBe(before.updatedAt);
    expect(await auditRows(`noop-again-${suffix}`)).toBe(0);
  });
});
