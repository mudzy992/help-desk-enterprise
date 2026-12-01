import type { PrismaService } from '../../common/prisma/prisma.service';
import { createInMemoryOrganizationalUnitPrisma } from './create-in-memory-organizational-unit-prisma';
import type { InMemoryOrganizationalUnit } from './create-in-memory-organizational-unit-prisma';
import { OrganizationalUnitError } from './organizational-unit.error';
import { organizationalUnitLimits } from './organizational-unit.limits';
import { updateOrganizationalUnit } from './update-organizational-unit';

/*
  W2.63 (`BA-organizational-units-08`): a rename rewrites every descendant while
  the tree-wide hierarchy lock is held. Above `maximumSubtreeRewriteNodes` the
  edit is refused *before* the transaction — otherwise one oversized move queues
  every other hierarchy writer behind a write whose length nobody bounded.

  The assertion is the ordering, not only the error: the lock must never be taken
  for a subtree the module refuses to rewrite.
*/
function seedUnit(
  memory: ReturnType<typeof createInMemoryOrganizationalUnitPrisma>,
  unit: { id: string; name: string; parentId: string | null; path: string },
): InMemoryOrganizationalUnit {
  const record: InMemoryOrganizationalUnit = {
    id: unit.id,
    name: unit.name,
    type: 'SECTOR',
    distinguishedName: `OU=${unit.name},DC=example,DC=test`,
    ouPath: unit.path,
    company: null,
    department: null,
    parentId: unit.parentId,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
  memory.seedUnit(record);
  return record;
}

function seedTree(descendantCount: number) {
  const memory = createInMemoryOrganizationalUnitPrisma();
  seedUnit(memory, { id: 'ou-root', name: 'Root', parentId: null, path: '/Root' });
  seedUnit(memory, {
    id: 'ou-branch',
    name: 'Branch',
    parentId: 'ou-root',
    path: '/Root/Branch',
  });
  for (let index = 0; index < descendantCount; index += 1) {
    seedUnit(memory, {
      id: `ou-leaf-${index}`,
      name: `Leaf ${index}`,
      parentId: 'ou-branch',
      path: `/Root/Branch/Leaf ${index}`,
    });
  }
  return memory;
}

type UnitDelegate = {
  findUnique: (args: { where: { id: string } }) => Promise<InMemoryOrganizationalUnit | null>;
  update: (args: unknown) => Promise<unknown>;
};

function unitsOf(
  memory: ReturnType<typeof createInMemoryOrganizationalUnitPrisma>,
): UnitDelegate {
  return memory.prisma.organizationalUnit as unknown as UnitDelegate;
}

function prismaOf(memory: ReturnType<typeof createInMemoryOrganizationalUnitPrisma>) {
  return memory.prisma as unknown as PrismaService;
}

describe('organizational unit rewrite budget (W2.63)', () => {
  it('rewrites a subtree at the cap', async () => {
    const memory = seedTree(organizationalUnitLimits.maximumSubtreeRewriteNodes);
    const prisma = prismaOf(memory);

    await updateOrganizationalUnit(prisma, 'ou-branch', { name: 'Renamed' });

    const renamed = await unitsOf(memory).findUnique({
      where: { id: 'ou-leaf-0' },
    });
    expect(renamed?.ouPath).toBe('/Root/Renamed/Leaf 0');
  });

  it('refuses one descendant past the cap before the lock and writes nothing', async () => {
    const memory = seedTree(organizationalUnitLimits.maximumSubtreeRewriteNodes + 1);
    const prisma = prismaOf(memory);
    const lock = jest.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 0);
    (prisma as unknown as { $executeRaw: unknown }).$executeRaw = lock;
    const write = jest.fn(unitsOf(memory).update);
    (memory.prisma.organizationalUnit as unknown as { update: unknown }).update = write;

    const error: unknown = await updateOrganizationalUnit(prisma, 'ou-branch', {
      name: 'Renamed',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OrganizationalUnitError);
    expect((error as OrganizationalUnitError).code).toBe('SUBTREE_TOO_LARGE');
    expect(lock).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    const unchanged = await unitsOf(memory).findUnique({
      where: { id: 'ou-branch' },
    });
    expect(unchanged?.name).toBe('Branch');
  });
});
