import type { PrismaService } from '../../common/prisma/prisma.service';
import { createInMemoryOrganizationalUnitPrisma } from './create-in-memory-organizational-unit-prisma';
import type { InMemoryOrganizationalUnit } from './create-in-memory-organizational-unit-prisma';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { updateOrganizationalUnit } from './update-organizational-unit';

/*
  W2.64 (`BA-organizational-units-09`): an identical PATCH used to run the whole
  write path — `UPDATE`, an `organizationalUnit.updated` audit row whose
  `before`/`after` were both empty, and a catalogue-revision bump that told every
  other instance its scope snapshot was stale.

  These tests pin the opposite contract: with no changed field the request
  returns the current detail and touches nothing — no lock, no transaction, no
  `update`, no audit, no revision — while a single changed field still takes the
  full path.
*/

type UnitDelegate = {
  update: (args: unknown) => Promise<unknown>;
  findUnique: (args: { where: { id: string } }) => Promise<unknown>;
};

function readUnit(
  memory: ReturnType<typeof createInMemoryOrganizationalUnitPrisma>,
  id: string,
): Promise<unknown> {
  return (memory.prisma.organizationalUnit as unknown as UnitDelegate).findUnique({
    where: { id },
  });
}

function unit(overrides: Partial<InMemoryOrganizationalUnit> = {}): InMemoryOrganizationalUnit {
  return {
    id: 'ou-root',
    name: 'Root',
    type: 'DIRECTORATE',
    distinguishedName: 'OU=Root,DC=example,DC=test',
    ouPath: '/Root',
    company: null,
    department: null,
    parentId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function setup(record: InMemoryOrganizationalUnit = unit()) {
  const memory = createInMemoryOrganizationalUnitPrisma();
  memory.seedUnit(record);
  const prisma = memory.prisma as unknown as PrismaService;
  const lock = jest.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 0);
  (prisma as unknown as { $executeRaw: unknown }).$executeRaw = lock;
  const update = jest.fn(
    (memory.prisma.organizationalUnit as unknown as UnitDelegate).update,
  );
  (memory.prisma.organizationalUnit as unknown as { update: unknown }).update = update;
  const audit = jest.fn(
    (memory.prisma.auditLog as unknown as { create: (args: unknown) => Promise<unknown> })
      .create,
  );
  (memory.prisma.auditLog as unknown as { create: unknown }).create = audit;
  const transaction = jest.fn(memory.prisma.$transaction);
  memory.prisma.$transaction = transaction as unknown as typeof memory.prisma.$transaction;
  return { memory, prisma, lock, update, audit, transaction };
}

describe('updateOrganizationalUnit no-op (W2.64)', () => {
  it('writes nothing for an identical body and still answers with the detail', async () => {
    const { memory, prisma, lock, update, audit, transaction } = setup();

    const detail = await updateOrganizationalUnit(prisma, 'ou-root', {
      name: 'Root',
      type: 'DIRECTORATE',
      distinguishedName: 'OU=Root,DC=example,DC=test',
      company: null,
      department: null,
      parentId: null,
    });

    expect(detail).toMatchObject({ id: 'ou-root', name: 'Root', ouPath: '/Root' });
    expect(update).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(memory.getCatalogRevision()).toBe(0n);
    const stored = (await readUnit(memory, 'ou-root')) as InMemoryOrganizationalUnit;
    expect(stored.updatedAt.toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });

  it('treats an empty body as "nothing changed" instead of a write', async () => {
    const { prisma, update, audit, lock } = setup();

    await updateOrganizationalUnit(prisma, 'ou-root', {});

    expect(update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });

  it('treats a whitespace edit that normalizes to the stored name as a no-op', async () => {
    const { prisma, update, audit } = setup();

    await updateOrganizationalUnit(prisma, 'ou-root', { name: '  Root  ' });

    expect(update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('still takes the write path when a single field changes', async () => {
    const { memory, prisma, update, audit, lock, transaction } = setup();

    await updateOrganizationalUnit(prisma, 'ou-root', { name: 'Renamed' }, {
      actorUserId: 'admin-1',
      requestId: 'req-1',
    });

    expect(update).toHaveBeenCalled();
    expect(lock).toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledTimes(1);
    const unitAudit = audit.mock.calls.find(
      (call) =>
        (call[0] as { data: { action: string } }).data.action ===
        auditLogActions.organizationalUnitUpdated,
    );
    const recorded = unitAudit?.[0] as {
      data: { entityId: string; metadata: { before: { name?: string }; after: { name?: string } } };
    };
    expect(recorded.data.entityId).toBe('ou-root');
    expect(recorded.data.metadata.before.name).toBe('Root');
    expect(recorded.data.metadata.after.name).toBe('Renamed');
    expect(memory.getCatalogRevision()).toBe(1n);
    const stored = (await readUnit(memory, 'ou-root')) as InMemoryOrganizationalUnit;
    expect(stored.name).toBe('Renamed');
    expect(stored.ouPath).toBe('/Renamed');
  });

  it('reports a company edit as a change even when name and parent stand still', async () => {
    const { prisma, update, audit } = setup();

    await updateOrganizationalUnit(prisma, 'ou-root', { company: 'Acme' }, {
      actorUserId: 'admin-1',
      requestId: 'req-2',
    });

    expect(update).toHaveBeenCalled();
    expect(
      audit.mock.calls.some(
        (call) =>
          (call[0] as { data: { action: string } }).data.action ===
          auditLogActions.organizationalUnitUpdated,
      ),
    ).toBe(true);
  });
});
