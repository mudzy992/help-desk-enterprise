/* eslint-disable @typescript-eslint/no-explicit-any -- the fake Prisma client
   intentionally accepts the loose `where` shapes the production code builds;
   re-declaring every generated Prisma input type here would add no safety. */
import type { OrganizationalUnitType } from '../../generated/prisma/enums';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { recordManualDirectoryCatalogChange } from '../directory-sync/record-manual-directory-catalog-change';
import { recordOrganizationalUnitChange } from './record-organizational-unit-change';
import { assertCatalogMirrorMatchesTree } from '../../test-support/catalog-mirror-invariant';
import { updateOrganizationalUnit } from './update-organizational-unit';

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
        jest.requireActual('../directory-sync/record-manual-directory-catalog-change').recordManualDirectoryCatalogChange,
      ).run,
    ),
  };
});

jest.mock('./get-organizational-unit', () => ({
  getOrganizationalUnit: jest.fn(async (_prisma: unknown, id: unknown) => ({ id })),
}));

/**
 * W2.37c: editing a unit lived on the manual-only catalogue route, so the tree
 * PATCH was never used by the screen and the mirror never learned about a rename,
 * a reparent or a type change. The operator saw "Ova OU nije u manual-only
 * katalogu" while editing a unit that was plainly in the tree.
 *
 * These tests treat the tree as the authority: name/type/parent go in, the DN is
 * derived, and the catalogue row is realigned (or adopted) in the same commit.
 */
describe('updateOrganizationalUnit — tree edit and catalogue mirror (W2.37c)', () => {
  type Unit = {
    id: string;
    name: string;
    type: OrganizationalUnitType;
    distinguishedName: string;
    ouPath: string;
    parentId: string | null;
    company: string | null;
    department: string | null;
    /** W2.59: real rows always carry it; the snapshot check compares it. */
    updatedAt?: Date;
  };

  type CatalogRow = {
    id: string;
    externalId: string;
    displayName: string;
    distinguishedName: string;
    organizationalUnitPath: string;
    parentExternalId: string | null;
    type: OrganizationalUnitType;
  };

  const root: Unit = {
    id: 'ou-root',
    name: 'Korisnici',
    type: 'SECTOR',
    distinguishedName: 'OU=Korisnici,DC=local',
    ouPath: '/Korisnici',
    parentId: null,
    company: null,
    department: null,
  };

  const branch: Unit = {
    id: 'ou-branch',
    name: 'Ogranak',
    type: 'BRANCH',
    distinguishedName: 'OU=Ogranak,OU=Korisnici,DC=local',
    ouPath: '/Korisnici/Ogranak',
    parentId: root.id,
    company: null,
    department: null,
  };

  const team: Unit = {
    id: 'ou-team',
    name: 'Tim',
    type: 'SERVICE',
    distinguishedName: 'OU=Tim,OU=Ogranak,OU=Korisnici,DC=local',
    ouPath: '/Korisnici/Ogranak/Tim',
    parentId: branch.id,
    company: null,
    department: null,
  };

  function createPrisma(units: Unit[], catalog: CatalogRow[]) {
    // Rows are normalised so every stored unit has a version, even when a fixture
    // does not spell one out — the production code reads `updatedAt` (W2.59).
    let versionTick = 0;
    const unitRows = new Map(
      units.map((unit) => [
        unit.id,
        { ...unit, updatedAt: unit.updatedAt ?? new Date('2026-09-10T10:00:00.000Z') },
      ]),
    );
    const catalogRows = new Map(catalog.map((row) => [row.id, { ...row }]));
    let nextIdentifier = 1;

    function listUnits(): Unit[] {
      return [...unitRows.values()];
    }

    function matchUnit(unit: Unit, where: Record<string, any>): boolean {
      if (where.id !== undefined && unit.id !== where.id) {
        return false;
      }
      if (where.ouPath?.startsWith !== undefined && !unit.ouPath.startsWith(where.ouPath.startsWith)) {
        return false;
      }
      if (where.ouPath?.in !== undefined && !where.ouPath.in.includes(unit.ouPath)) {
        return false;
      }
      if (where.NOT !== undefined) {
        const negated = where.NOT;
        if (negated.id !== undefined && negated.id === unit.id) {
          return false;
        }
        if (negated.id?.in !== undefined && negated.id.in.includes(unit.id)) {
          return false;
        }
      }
      if (where.OR !== undefined) {
        const matches = (where.OR as Record<string, any>[]).some((clause) => {
          if (clause.distinguishedName?.equals !== undefined) {
            return (
              clause.distinguishedName.equals.toLowerCase() ===
              unit.distinguishedName.toLowerCase()
            );
          }
          if (clause.ouPath !== undefined && typeof clause.ouPath === 'string') {
            return clause.ouPath === unit.ouPath;
          }
          return false;
        });
        if (!matches) {
          return false;
        }
      }
      return true;
    }

    function matchCatalog(row: CatalogRow, where: Record<string, any>): boolean {
      if (where.id !== undefined && row.id !== where.id) {
        return false;
      }
      if (
        where.organizationalUnitPath?.startsWith !== undefined &&
        !row.organizationalUnitPath.startsWith(where.organizationalUnitPath.startsWith)
      ) {
        return false;
      }
      if (where.OR !== undefined) {
        return (where.OR as Record<string, any>[]).some((clause) =>
          clause.organizationalUnitPath !== undefined
            ? clause.organizationalUnitPath === row.organizationalUnitPath
            : clause.distinguishedName === row.distinguishedName,
        );
      }
      return true;
    }

    const organizationalUnit = {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        unitRows.get(where.id) ?? null,
      ),
      findFirst: jest.fn(async ({ where }: { where: Record<string, any> }) =>
        listUnits().find((unit) => matchUnit(unit, where)) ?? null,
      ),
      findMany: jest.fn(async ({ where, select }: { where?: Record<string, any>; select?: unknown }) => {
        const rows = listUnits().filter((unit) => (where === undefined ? true : matchUnit(unit, where)));
        return select === undefined ? rows.map((unit) => ({ ...unit })) : rows.map((unit) => ({ ...unit }));
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Unit> }) => {
        const current = unitRows.get(where.id);
        if (current === undefined) {
          throw new Error('missing unit');
        }
        const next = {
          ...current,
          ...data,
          // Monotonic, like the database: a later write is a later version.
          updatedAt: new Date(`2026-09-10T11:00:0${versionTick++}.000Z`),
        };
        unitRows.set(where.id, next);
        return next;
      }),
      count: jest.fn(async () => 0),
    };

    const manualDirectoryOrganizationalUnit = {
      findMany: jest.fn(async ({ where }: { where: Record<string, any> }) =>
        [...catalogRows.values()].filter((row) => matchCatalog(row, where)),
      ),
      findFirst: jest.fn(async ({ where }: { where: Record<string, any> }) =>
        [...catalogRows.values()].find((row) => matchCatalog(row, where)) ?? null,
      ),
      findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const rows = [...catalogRows.values()];
        if (where.distinguishedName !== undefined) {
          return rows.find((row) => row.distinguishedName === where.distinguishedName) ?? null;
        }
        if (where.organizationalUnitPath !== undefined) {
          return rows.find((row) => row.organizationalUnitPath === where.organizationalUnitPath) ?? null;
        }
        return null;
      }),
      create: jest.fn(async ({ data }: { data: Omit<CatalogRow, 'id'> }) => {
        const row: CatalogRow = { id: `catalog-${nextIdentifier++}`, ...data };
        catalogRows.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<CatalogRow> }) => {
        const current = catalogRows.get(where.id);
        if (current === undefined) {
          throw new Error('missing catalog row');
        }
        const next = { ...current, ...data };
        catalogRows.set(where.id, next);
        return next;
      }),
    };

    type FakePrisma = Record<string, unknown> & {
      $transaction: (run: (client: unknown) => Promise<unknown>) => Promise<unknown>;
    };

    const prisma: FakePrisma = {
      organizationalUnit,
      manualDirectoryOrganizationalUnit,
      userRole: { findMany: jest.fn(async () => []) },
      organizationalUnitCatalogRevision: { upsert: jest.fn(async () => ({})) },
      $executeRaw: jest.fn(async () => 1),
      $transaction: jest.fn(async (run: (client: unknown) => Promise<unknown>) =>
        run(prisma),
      ) as unknown as FakePrisma['$transaction'],
    };

    return {
      prisma,
      units: () => [...unitRows.values()],
      unitById: (id: string) => unitRows.get(id) ?? null,
      catalogRows: () => [...catalogRows.values()],
      catalogByPath: (path: string) =>
        [...catalogRows.values()].find((row) => row.organizationalUnitPath === path) ?? null,
    };
  }

  const baseCatalog: CatalogRow[] = [
    {
      id: 'catalog-root',
      externalId: 'hash-korisnici',
      displayName: root.name,
      distinguishedName: root.distinguishedName,
      organizationalUnitPath: root.ouPath,
      parentExternalId: null,
      type: root.type,
    },
    {
      id: 'catalog-branch',
      externalId: 'hash-ogranak',
      displayName: branch.name,
      distinguishedName: branch.distinguishedName,
      organizationalUnitPath: branch.ouPath,
      parentExternalId: 'hash-korisnici',
      type: branch.type,
    },
    {
      id: 'catalog-team',
      externalId: 'hash-tim',
      displayName: team.name,
      distinguishedName: team.distinguishedName,
      organizationalUnitPath: team.ouPath,
      parentExternalId: 'hash-ogranak',
      type: team.type,
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  /*
   * W2.37d: `links` spaja jedinicu sa njenim redom u katalogu preko `externalId`-a.
   * Bez toga se poslije preimenovanja stari red (stari DN, stari put) i nova
   * jedinica ne mogu spojiti, pa bi drift prošao kao „manual-only red".
   */
  const links = [
    { organizationalUnitId: root.id, externalId: 'hash-korisnici' },
    { organizationalUnitId: branch.id, externalId: 'hash-ogranak' },
    { organizationalUnitId: team.id, externalId: 'hash-tim' },
  ];

  it('renames a unit and rewrites the subtree in the tree and in the mirror', async () => {
    const fake = createPrisma([root, branch, team], baseCatalog);

    await updateOrganizationalUnit(
      fake.prisma as never,
      branch.id,
      { name: 'Prodaja' },
      { actorUserId: 'admin-1', requestId: 'req-1' },
    );

    expect(fake.unitById(branch.id)).toMatchObject({
      name: 'Prodaja',
      distinguishedName: 'OU=Prodaja,OU=Korisnici,DC=local',
      ouPath: '/Korisnici/Prodaja',
    });
    expect(fake.unitById(team.id)).toMatchObject({
      distinguishedName: 'OU=Tim,OU=Prodaja,OU=Korisnici,DC=local',
      ouPath: '/Korisnici/Prodaja/Tim',
    });
    expect(fake.unitById(team.id)?.parentId).toBe(branch.id);

    expect(fake.catalogRows()).toHaveLength(3);
    expect(fake.catalogByPath('/Korisnici/Prodaja')).toMatchObject({
      displayName: 'Prodaja',
      distinguishedName: 'OU=Prodaja,OU=Korisnici,DC=local',
      parentExternalId: 'hash-korisnici',
    });
    expect(fake.catalogByPath('/Korisnici/Prodaja/Tim')).toMatchObject({
      displayName: 'Tim',
      distinguishedName: 'OU=Tim,OU=Prodaja,OU=Korisnici,DC=local',
      parentExternalId: 'hash-ogranak',
    });

    // W2.37d: stablo je izvor istine — mirror mora imati isti DN i put za oba reda.
    assertCatalogMirrorMatchesTree(fake.units() as never, fake.catalogRows() as never, {
      links,
    });

    const catalogAudit = jest.mocked(recordManualDirectoryCatalogChange).mock.calls.at(0)?.[1];
    expect(catalogAudit).toMatchObject({
      action: auditLogActions.directoryCatalogUnitUpdated,
      metadata: {
        source: 'organizational_units',
        before: { name: 'Ogranak', organizationalUnitPath: '/Korisnici/Ogranak' },
        after: { name: 'Prodaja', organizationalUnitPath: '/Korisnici/Prodaja' },
      },
    });
  });

  it('reparents a unit and derives its DN under the new parent', async () => {
    const sales: Unit = {
      id: 'ou-sales',
      name: 'Prodaja',
      type: 'SECTOR',
      distinguishedName: 'OU=Prodaja,DC=local',
      ouPath: '/Prodaja',
      parentId: null,
      company: null,
      department: null,
    };
    const fake = createPrisma([root, branch, team, sales], baseCatalog);

    await updateOrganizationalUnit(fake.prisma as never, branch.id, { parentId: sales.id });

    expect(fake.unitById(branch.id)).toMatchObject({
      parentId: sales.id,
      distinguishedName: 'OU=Ogranak,OU=Prodaja,DC=local',
      ouPath: '/Prodaja/Ogranak',
    });
    expect(fake.unitById(team.id)).toMatchObject({
      ouPath: '/Prodaja/Ogranak/Tim',
      distinguishedName: 'OU=Tim,OU=Ogranak,OU=Prodaja,DC=local',
    });

    const adoptedParent = fake.catalogByPath('/Prodaja');
    expect(adoptedParent).not.toBeNull();
    expect(fake.catalogByPath('/Prodaja/Ogranak')?.parentExternalId).toBe(
      adoptedParent?.externalId,
    );
    expect(fake.catalogByPath('/Prodaja/Ogranak/Tim')?.parentExternalId).toBe('hash-ogranak');
    assertCatalogMirrorMatchesTree(fake.units() as never, fake.catalogRows() as never, {
      links,
    });
  });

  it('edits a unit that exists only in the tree and adopts it into the mirror', async () => {
    const treeOnly: Unit = {
      id: 'ou-only',
      name: 'Podrska',
      type: 'SERVICE',
      distinguishedName: 'OU=Podrska,OU=Korisnici,DC=local',
      ouPath: '/Korisnici/Podrska',
      parentId: root.id,
      company: null,
      department: null,
    };
    const fake = createPrisma([root, treeOnly], [
      {
        id: 'catalog-root',
        externalId: 'hash-korisnici',
        displayName: root.name,
        distinguishedName: root.distinguishedName,
        organizationalUnitPath: root.ouPath,
        parentExternalId: null,
        type: root.type,
      },
    ]);

    await expect(
      updateOrganizationalUnit(fake.prisma as never, treeOnly.id, { name: 'Podrška' }),
    ).resolves.toBeDefined();

    expect(fake.catalogByPath('/Korisnici/Podrška')).toMatchObject({
      displayName: 'Podrška',
      distinguishedName: 'OU=Podrška,OU=Korisnici,DC=local',
      parentExternalId: 'hash-korisnici',
    });
    expect(jest.mocked(recordManualDirectoryCatalogChange).mock.calls.at(0)?.[1]).toMatchObject({
      action: auditLogActions.directoryCatalogUnitCreated,
      metadata: { source: 'organizational_units' },
    });
    // Adopted row must not duplicate the tree's DN or path.
    assertCatalogMirrorMatchesTree(fake.units() as never, fake.catalogRows() as never);
  });

  it('keeps the stored DN when only the type changes', async () => {
    const fake = createPrisma([root, branch], baseCatalog);

    await updateOrganizationalUnit(fake.prisma as never, branch.id, { type: 'SECTOR' });

    expect(fake.unitById(branch.id)).toMatchObject({
      type: 'SECTOR',
      distinguishedName: branch.distinguishedName,
      ouPath: branch.ouPath,
    });
    expect(fake.catalogByPath(branch.ouPath)).toMatchObject({ type: 'SECTOR' });
  });

  it('refuses to guess a namespace when a root rename has no DC to hang on', async () => {
    const namespaceLess: Unit = {
      id: 'ou-ns',
      name: 'Korisnici',
      type: 'SECTOR',
      distinguishedName: 'OU=Korisnici',
      ouPath: '/Korisnici',
      parentId: null,
      company: null,
      department: null,
    };
    const fake = createPrisma([namespaceLess], []);

    await expect(
      updateOrganizationalUnit(fake.prisma as never, namespaceLess.id, { name: 'Ljudi' }),
    ).rejects.toMatchObject({ code: 'DIRECTORY_NAMESPACE_UNKNOWN' });
    expect(fake.unitById(namespaceLess.id)?.name).toBe('Korisnici');
    expect(jest.mocked(recordOrganizationalUnitChange)).not.toHaveBeenCalled();
  });
});
