import { ConflictException } from '@nestjs/common';
import { createInMemoryOrganizationalUnitPrisma } from './create-in-memory-organizational-unit-prisma';
import { mapOrganizationalUnitError } from './map-organizational-unit-error';
import { OrganizationalUnitError } from './organizational-unit.error';
import { createOrganizationalUnit } from './create-organizational-unit';
import { organizationalUnitHierarchyLockKey } from './organizational-unit-hierarchy-lock';
import { updateOrganizationalUnit } from './update-organizational-unit';

/*
  W2.59 (`BA-organizational-units-03`) — stale-snapshot hierarchy rewrite.

  Before this package `updateOrganizationalUnit` read the unit, its parent, its
  descendants and the path/DN conflicts **outside** `$transaction`, and the
  transaction then rewrote the subtree from that snapshot without any lock or
  version check. Two requests could therefore both pass every check against the
  same state and the later write produced a parent/path/DN mixture that never
  existed in a single committed state.

  What is proven here, deterministically:

  - every hierarchy writer takes the tree-wide transaction lock **before** it
    reads or writes anything inside the transaction;
  - an edit whose snapshot is no longer the committed one is refused with
    `STALE_HIERARCHY_SNAPSHOT` instead of overwriting (unit row, descendant set
    and parent row each on their own);
  - availability is decided **again** under the lock, so a path taken by a
    sibling subtree while this request waited cannot be overwritten;
  - a create rebuilds its path from the parent's committed state.

  The interleaving is produced by running the competing committed write right
  before the transaction callback starts — which is exactly the ordering a
  writer sees when it loses the race for the lock. The real-Postgres proof (the
  lock actually blocking, `pg_advisory_xact_lock` actually being issued) lives in
  `organizational-unit-hierarchy-concurrency.integration.spec.ts`.
*/

jest.mock('./record-organizational-unit-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordOrganizationalUnitChange: jest.fn(
      createAuditWriterDouble(
        'recordOrganizationalUnitChange',
        jest.requireActual('./record-organizational-unit-change').recordOrganizationalUnitChange,
      ).run,
    ),
  };
});
jest.mock('../directory-sync/record-manual-directory-catalog-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordManualDirectoryCatalogChange: jest.fn(
      createAuditWriterDouble(
        'recordManualDirectoryCatalogChange',
        jest.requireActual('../directory-sync/record-manual-directory-catalog-change')
          .recordManualDirectoryCatalogChange,
      ).run,
    ),
  };
});
jest.mock('./get-organizational-unit', () => ({
  getOrganizationalUnit: jest.fn(async (_prisma: unknown, id: unknown) => ({ id })),
}));

const version = (iso: string) => new Date(iso);

type InMemoryPrisma = ReturnType<typeof createInMemoryOrganizationalUnitPrisma>;

function seedTree(memory: InMemoryPrisma): void {
  memory.seedUnit({
    id: 'ou-root',
    name: 'Korisnici',
    type: 'DIRECTORATE',
    distinguishedName: 'OU=Korisnici,DC=local',
    ouPath: '/Korisnici',
    company: null,
    department: null,
    parentId: null,
    createdAt: version('2026-09-10T10:00:00.000Z'),
    updatedAt: version('2026-09-10T10:00:00.000Z'),
  });
  memory.seedUnit({
    id: 'ou-branch',
    name: 'Ogranak',
    type: 'BRANCH',
    distinguishedName: 'OU=Ogranak,OU=Korisnici,DC=local',
    ouPath: '/Korisnici/Ogranak',
    company: null,
    department: null,
    parentId: 'ou-root',
    createdAt: version('2026-09-10T10:00:00.000Z'),
    updatedAt: version('2026-09-10T10:00:00.000Z'),
  });
  memory.seedUnit({
    id: 'ou-team',
    name: 'Tim',
    type: 'SERVICE',
    distinguishedName: 'OU=Tim,OU=Ogranak,OU=Korisnici,DC=local',
    ouPath: '/Korisnici/Ogranak/Tim',
    company: null,
    department: null,
    parentId: 'ou-branch',
    createdAt: version('2026-09-10T10:00:00.000Z'),
    updatedAt: version('2026-09-10T10:00:00.000Z'),
  });
}

type Delegates = InMemoryPrisma['prisma'] & {
  $transaction: (callback: (client: unknown) => Promise<unknown>) => Promise<unknown>;
};

/**
 * Runs `competingWrite` as a *committed* write that lands after this request has
 * read its snapshot and before it acquires the lock. The in-memory client copies
 * its store per transaction, so a write made here is committed state the
 * transaction must observe as "someone else got there first".
 */
function withCompetingWrite(
  memory: InMemoryPrisma,
  competingWrite: () => Promise<unknown>,
): Delegates {
  const prisma = memory.prisma as unknown as Delegates;
  const delegate = prisma.$transaction;
  prisma.$transaction = async (callback) => {
    await competingWrite();
    return delegate(callback);
  };
  return prisma;
}

/**
 * The in-memory client exposes its delegates as `Record<string, unknown>`; this
 * spec calls them directly to stage a competing committed write, so it needs the
 * three shapes it uses and nothing more.
 */
type UnitDelegate = {
  create: (args: { data: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  update: (args: {
    where: { id: string };
    data: Record<string, unknown>;
  }) => Promise<Record<string, unknown> | null>;
  findFirst: (args: { where: Record<string, unknown> }) => Promise<Record<string, unknown> | null>;
  findUnique: (args: { where: { id: string } }) => Promise<Record<string, unknown> | null>;
};

function units(memory: InMemoryPrisma): UnitDelegate {
  return memory.prisma.organizationalUnit as unknown as UnitDelegate;
}

function readUnit(memory: InMemoryPrisma, id: string) {
  return units(memory).findUnique({ where: { id } });
}

describe('organizational unit hierarchy serialization (W2.59)', () => {
  it('answers the stale snapshot as 409 with a stable code', () => {
    const mapped = mapOrganizationalUnitError(
      new OrganizationalUnitError('STALE_HIERARCHY_SNAPSHOT'),
    );
    expect(mapped).toBeInstanceOf(ConflictException);
    expect((mapped as ConflictException).getResponse()).toMatchObject({
      code: 'STALE_HIERARCHY_SNAPSHOT',
      message: expect.stringContaining('reload'),
    });
  });

  it('takes the tree-wide lock before the first write inside the transaction', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = memory.prisma as unknown as Delegates;
    const lock = jest.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 0);
    prisma.$executeRaw = lock as unknown as Delegates['$executeRaw'];
    const write = memory.prisma.organizationalUnit.update as unknown as (
      args: unknown,
    ) => Promise<unknown>;
    const writeSpy = jest.fn(write);
    (memory.prisma.organizationalUnit as Record<string, unknown>).update = writeSpy;

    await updateOrganizationalUnit(prisma as never, 'ou-branch', { name: 'Prodaja' });

    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.calls[0]?.[1]).toBe(organizationalUnitHierarchyLockKey.namespace);
    expect(lock.mock.calls[0]?.[2]).toBe(organizationalUnitHierarchyLockKey.resource);
    expect(writeSpy).toHaveBeenCalled();
    // Ordering is the whole point: the lock precedes every row write.
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
      writeSpy.mock.invocationCallOrder[0]!,
    );
  });

  it('refuses the edit when the unit row moved while it waited for the lock', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = withCompetingWrite(memory, async () => {
      await units(memory).update({
        where: { id: 'ou-branch' },
        data: { name: 'Podrška' },
      });
    });

    await expect(
      updateOrganizationalUnit(prisma as never, 'ou-branch', { name: 'Prodaja' }),
    ).rejects.toMatchObject({ code: 'STALE_HIERARCHY_SNAPSHOT' });

    // The competing rename stands; nothing was overwritten on top of it.
    await expect(readUnit(memory, 'ou-branch')).resolves.toMatchObject({
      name: 'Podrška',
    });
    expect((await readUnit(memory, 'ou-team'))?.ouPath).toBe('/Korisnici/Ogranak/Tim');
  });

  it('refuses the edit when a descendant appeared while it waited for the lock', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = withCompetingWrite(memory, async () => {
      await units(memory).create({
        data: {
          name: 'Novi',
          type: 'SERVICE',
          distinguishedName: 'OU=Novi,OU=Ogranak,OU=Korisnici,DC=local',
          ouPath: '/Korisnici/Ogranak/Novi',
          parentId: 'ou-branch',
        },
      });
    });

    // A blind rewrite of the snapshot would have left this child on the old path.
    await expect(
      updateOrganizationalUnit(prisma as never, 'ou-branch', { name: 'Prodaja' }),
    ).rejects.toMatchObject({ code: 'STALE_HIERARCHY_SNAPSHOT' });

    const child = await units(memory).findFirst({
      where: { ouPath: '/Korisnici/Ogranak/Novi' },
    });
    expect(child).not.toBeNull();
  });

  it('refuses the edit when the parent row moved (its DN is an input to ours)', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = withCompetingWrite(memory, async () => {
      // A parent-only edit — no descendant rewrite, so the child row itself is
      // untouched and only the parent term of the snapshot can catch it.
      await units(memory).update({
        where: { id: 'ou-root' },
        data: { type: 'SECTOR' },
      });
    });

    await expect(
      updateOrganizationalUnit(prisma as never, 'ou-branch', { name: 'Ogranak 2' }),
    ).rejects.toMatchObject({ code: 'STALE_HIERARCHY_SNAPSHOT' });
  });

  it('re-decides availability under the lock: a sibling that took the path wins', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = withCompetingWrite(memory, async () => {
      await units(memory).create({
        data: {
          name: 'Prodaja',
          type: 'BRANCH',
          distinguishedName: 'OU=Prodaja,OU=Korisnici,DC=local',
          ouPath: '/Korisnici/Prodaja',
          parentId: 'ou-root',
        },
      });
    });

    // The pre-transaction check saw a free identity; only the check inside the
    // lock sees the sibling. Either duplicate code is the same outcome here — the
    // request is refused as a domain conflict, the sibling keeps the path.
    await expect(
      updateOrganizationalUnit(prisma as never, 'ou-branch', { name: 'Prodaja' }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^DUPLICATE_(OU_PATH|DISTINGUISHED_NAME)$/u),
    });

    const winner = await units(memory).findFirst({
      where: { ouPath: '/Korisnici/Prodaja' },
    });
    expect(winner).toMatchObject({ name: 'Prodaja' });
    // Nothing was written on top of the sibling.
    await expect(readUnit(memory, 'ou-branch')).resolves.toMatchObject({
      ouPath: '/Korisnici/Ogranak',
      distinguishedName: 'OU=Ogranak,OU=Korisnici,DC=local',
    });
  });

  it('rewrites the subtree when nothing moved', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);

    await updateOrganizationalUnit(memory.prisma as never, 'ou-branch', {
      name: 'Prodaja',
    });

    expect(await readUnit(memory, 'ou-branch')).toMatchObject({
      ouPath: '/Korisnici/Prodaja',
      distinguishedName: 'OU=Prodaja,OU=Korisnici,DC=local',
    });
    expect(await readUnit(memory, 'ou-team')).toMatchObject({
      ouPath: '/Korisnici/Prodaja/Tim',
      distinguishedName: 'OU=Tim,OU=Prodaja,OU=Korisnici,DC=local',
    });
  });

  it('create rebuilds the path from the locked parent and takes the lock first', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = memory.prisma as unknown as Delegates;
    const lock = jest.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 0);
    prisma.$executeRaw = lock as unknown as Delegates['$executeRaw'];
    const create = memory.prisma.organizationalUnit.create as unknown as (
      args: unknown,
    ) => Promise<unknown>;
    const createSpy = jest.fn(create);
    (memory.prisma.organizationalUnit as Record<string, unknown>).create = createSpy;

    const created = await createOrganizationalUnit(prisma as never, {
      name: 'Podrška',
      type: 'SERVICE',
      distinguishedName: 'OU=Podrška,OU=Ogranak,OU=Korisnici,DC=local',
      parentId: 'ou-branch',
    });

    expect(created.ouPath).toBe('/Korisnici/Ogranak/Podrška');
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
      createSpy.mock.invocationCallOrder[0]!,
    );
  });

  it('create is refused when the parent moved between the input and the lock', async () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    seedTree(memory);
    const prisma = withCompetingWrite(memory, async () => {
      await units(memory).update({
        where: { id: 'ou-branch' },
        data: {
          name: 'Prodaja',
          ouPath: '/Korisnici/Prodaja',
          distinguishedName: 'OU=Prodaja,OU=Korisnici,DC=local',
        },
      });
    });

    // The DN the caller sent names the parent as it was before the move; writing
    // it would either strand the child under a path the parent no longer has or
    // silently re-derive an identity the caller never asked for.
    await expect(
      createOrganizationalUnit(prisma as never, {
        name: 'Podrška',
        type: 'SERVICE',
        distinguishedName: 'OU=Podrška,OU=Ogranak,OU=Korisnici,DC=local',
        parentId: 'ou-branch',
      }),
    ).rejects.toMatchObject({ code: 'DISTINGUISHED_NAME_PARENT_MISMATCH' });
  });
});
