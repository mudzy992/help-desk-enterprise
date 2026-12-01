import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { organizationalUnitHierarchyLockKey } from './organizational-unit-hierarchy-lock';
import { updateOrganizationalUnit } from './update-organizational-unit';

/*
  W2.59 (`BA-organizational-units-03`) on real rows and real sessions.

  The unit spec (`organizational-unit-hierarchy-serialization.spec.ts`) stages the
  interleaving deterministically; this file proves the two things only a database
  can prove:

  1. `pg_advisory_xact_lock` is actually issued with the documented key and really
     blocks a second writer — the edit waits, then decides against committed
     state, and refuses with `STALE_HIERARCHY_SNAPSHOT` instead of overwriting;
  2. under genuinely parallel ancestor/descendant writes the table never ends up
     holding a parent/path/DN combination that no single state produced, and no
     rejection is an internal error (the failure the audit described: a later
     write returning the path/DN of the earlier snapshot next to the other
     request's parent).

  Skips locally (no database); its evidence is the CI integration job.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('organizational unit hierarchy serialization (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient;
  let lockHolder: PrismaClient;
  // Each seed gets its own namespace: the rows of one test are renamed and
  // reparented by it, and a second seed under the same DN would collide on the
  // W2.58 `lower("distinguishedName")` index instead of exercising this package.
  let seedIndex = 0;
  const suffix = `${process.pid}-${Date.now()}`;
  let namespace = `DC=w259-${suffix}`;
  let pathRoot = `/w259-${suffix}`;

  type Seeded = {
    readonly rootId: string;
    readonly branchId: string;
    readonly teamId: string;
  };

  async function seed(): Promise<Seeded> {
    seedIndex += 1;
    namespace = `DC=w259-${suffix}-${seedIndex}`;
    pathRoot = `/w259-${suffix}-${seedIndex}`;
    const root = await prisma.organizationalUnit.create({
      data: {
        name: 'Korisnici',
        type: 'DIRECTORATE',
        distinguishedName: `OU=Korisnici,${namespace}`,
        ouPath: `${pathRoot}/Korisnici`,
      },
    });
    const branch = await prisma.organizationalUnit.create({
      data: {
        name: 'Ogranak',
        type: 'BRANCH',
        distinguishedName: `OU=Ogranak,OU=Korisnici,${namespace}`,
        ouPath: `${root.ouPath}/Ogranak`,
        parentId: root.id,
      },
    });
    const team = await prisma.organizationalUnit.create({
      data: {
        name: 'Tim',
        type: 'SERVICE',
        distinguishedName: `OU=Tim,OU=Ogranak,OU=Korisnici,${namespace}`,
        ouPath: `${branch.ouPath}/Tim`,
        parentId: branch.id,
      },
    });
    return { rootId: root.id, branchId: branch.id, teamId: team.id };
  }

  afterAll(async () => {
    if (prisma) {
      await prisma.organizationalUnit.deleteMany({
        where: { ouPath: { contains: `w259-${suffix}` } },
      });
      await prisma.$disconnect();
    }
    if (lockHolder) {
      await lockHolder.$disconnect();
    }
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    lockHolder = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    await prisma.$connect();
    await lockHolder.$connect();
  });

  /**
   * Every child's path and DN must be exactly what its committed parent implies.
   * A stale-snapshot rewrite produced the opposite: a row whose DN was derived
   * from one parent while `parentId` pointed at another.
   */
  async function expectConsistentSubtree(ids: readonly string[]): Promise<void> {
    const rows = await prisma.organizationalUnit.findMany();
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of ids) {
      const row = byId.get(id);
      expect(row).toBeDefined();
      if (row === undefined || row.parentId === null) {
        continue;
      }
      const parent = byId.get(row.parentId);
      expect(parent).toBeDefined();
      expect(row.ouPath).toBe(`${parent!.ouPath}/${row.name}`);
      expect(row.distinguishedName).toBe(`OU=${row.name},${parent!.distinguishedName}`);
    }
  }

  it('makes a waiting edit decide against committed state instead of overwriting', async () => {
    const seeded = await seed();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });

    // A second session holds the hierarchy lock, exactly as a competing writer
    // would while it commits its own rename.
    const holding = lockHolder.$transaction(
      async (transaction) => {
        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${organizationalUnitHierarchyLockKey.namespace}, ${organizationalUnitHierarchyLockKey.resource})`;
        acquired();
        await gate;
      },
      { timeout: 60_000 },
    );
    await ready;

    // The edit reads its snapshot now, then blocks on the lock.
    const waiting = updateOrganizationalUnit(prisma as never, seeded.branchId, {
      name: 'Prodaja',
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The competing write commits while the edit is still waiting.
    await prisma.organizationalUnit.update({
      where: { id: seeded.branchId },
      data: {
        name: 'Podrška',
        ouPath: `${pathRoot}/Korisnici/Podrška`,
        distinguishedName: `OU=Podrška,OU=Korisnici,${namespace}`,
      },
    });

    release();
    await holding;

    await expect(waiting).rejects.toMatchObject({ code: 'STALE_HIERARCHY_SNAPSHOT' });

    const stored = await prisma.organizationalUnit.findUniqueOrThrow({
      where: { id: seeded.branchId },
    });
    expect(stored.name).toBe('Podrška');
  });

  it('keeps one valid outcome when an ancestor rename and a descendant move run in parallel', async () => {
    const seeded = await seed();

    const outcomes = await Promise.allSettled([
      updateOrganizationalUnit(prisma as never, seeded.branchId, { name: 'Prodaja' }),
      updateOrganizationalUnit(prisma as never, seeded.teamId, { parentId: seeded.rootId }),
      updateOrganizationalUnit(prisma as never, seeded.teamId, { name: 'Podrška' }),
    ]);

    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
    );

    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const outcome of rejected) {
      // A conflict is a domain answer; an internal error or a lost-row update
      // (`P2025`) would mean the writers were not serialized at all.
      expect(outcome.reason).toMatchObject({ code: 'STALE_HIERARCHY_SNAPSHOT' });
    }

    await expectConsistentSubtree([seeded.rootId, seeded.branchId, seeded.teamId]);
  });
});
