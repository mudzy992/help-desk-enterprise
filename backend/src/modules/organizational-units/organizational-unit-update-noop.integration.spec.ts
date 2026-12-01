import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { updateOrganizationalUnit } from './update-organizational-unit';

/*
  W2.64 (`BA-organizational-units-09`) against real PostgreSQL.

  `updatedAt` is `@updatedAt`, and the catalogue revision is a row in another
  table, so "the write did not happen" is only provable where those live. The
  unit spec (`update-organizational-unit.noop.spec.ts`) stages the same contract
  on the in-memory client; this file pins the columns.

  Acceptance: an identical PATCH leaves `updatedAt` alone, writes no change audit
  and does not invalidate the catalogue.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('identical organizational unit PATCH writes nothing (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let unitId = '';
  const suffix = `${process.pid}-${Date.now()}`;

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  async function catalogRevision(): Promise<bigint> {
    const row = await database().organizationalUnitCatalogRevision.findUnique({
      where: { id: 1 },
      select: { revision: true },
    });
    return row?.revision ?? 0n;
  }

  async function unitAuditCount(requestId: string): Promise<number> {
    return database().auditLog.count({
      where: {
        entityId: unitId,
        requestId,
        action: auditLogActions.organizationalUnitUpdated,
      },
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    // Name, path and DN are derived from one value: a fixture whose stored path
    // disagrees with its name would make "identical" a real edit and the test
    // would pass for the wrong reason.
    const unit = await database().organizationalUnit.create({
      data: {
        name: `W264 ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=W264 ${suffix},DC=w264,DC=test`,
        ouPath: `/W264 ${suffix}`,
      },
      select: { id: true },
    });
    unitId = unit.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    await db.auditLog.deleteMany({ where: { entityId: unitId } });
    if (unitId !== '') await db.organizationalUnit.deleteMany({ where: { id: unitId } });
    await db.$disconnect();
  });

  it('does not move `updatedAt`, audit or the catalogue revision for an identical body', async () => {
    const before = await database().organizationalUnit.findUniqueOrThrow({
      where: { id: unitId },
    });
    const revisionBefore = await catalogRevision();

    const detail = await updateOrganizationalUnit(
      database() as unknown as PrismaService,
      unitId,
      {
        name: before.name,
        type: before.type,
        distinguishedName: before.distinguishedName,
        company: before.company,
        department: before.department,
        parentId: before.parentId,
      },
      { actorUserId: null, requestId: `noop-${suffix}` },
    );

    expect(detail.id).toBe(unitId);
    expect(detail.name).toBe(before.name);

    const after = await database().organizationalUnit.findUniqueOrThrow({
      where: { id: unitId },
    });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(await unitAuditCount(`noop-${suffix}`)).toBe(0);
    expect(await catalogRevision()).toBe(revisionBefore);
  });

  it('still writes exactly one audit row and bumps the revision for a real edit', async () => {
    const before = await database().organizationalUnit.findUniqueOrThrow({
      where: { id: unitId },
    });
    const revisionBefore = await catalogRevision();

    await updateOrganizationalUnit(
      database() as unknown as PrismaService,
      unitId,
      { company: `Acme ${suffix}` },
      { actorUserId: null, requestId: `changed-${suffix}` },
    );

    const after = await database().organizationalUnit.findUniqueOrThrow({
      where: { id: unitId },
    });
    expect(after.company).toBe(`Acme ${suffix}`);
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
    expect(await unitAuditCount(`changed-${suffix}`)).toBe(1);
    expect(await catalogRevision()).toBe(revisionBefore + 1n);
  });
});
