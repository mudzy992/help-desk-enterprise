import { auditLogActions } from '../audit-log/audit-log.constants';
import { recordUserChange } from '../users/record-user-change';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { createInMemoryOrganizationalUnitPrisma } from './create-in-memory-organizational-unit-prisma';
import { OrganizationalUnitsService } from './organizational-units.service';
import {
  createTestOrganizationalUnitScopeLoader,
  testOrganizationalUnitAdminContext,
} from './create-test-organizational-unit-scope';

jest.mock('../users/record-user-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordUserChange: jest.fn(
      createAuditWriterDouble(
        'recordUserChange',
        jest.requireActual('../users/record-user-change').recordUserChange,
      ).run,
    ),
  };
});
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
jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));


const createScopeLoader = () => createTestOrganizationalUnitScopeLoader();
const administratorContext = testOrganizationalUnitAdminContext;

describe('OrganizationalUnitsService user mapping', () => {
  beforeEach(() => jest.mocked(recordUserChange).mockClear());
  const setup = () => {
    const memory = createInMemoryOrganizationalUnitPrisma();
    const service = new OrganizationalUnitsService(
      memory.prisma as never,
      createScopeLoader() as never,
    );
    return { ...memory, service };
  };

  it('assigns, reassigns, and lists users for an OU', async () => {
    const { service, seedUser, prisma } = setup();
    const first = await service.create({
      name: 'Korisnici',
      type: 'DIRECTORATE',
      distinguishedName: 'OU=Korisnici,DC=example,DC=com',
    });
    const second = await service.create({
      name: 'Direkcija',
      type: 'DIRECTORATE',
      distinguishedName: 'OU=Direkcija,OU=Korisnici,DC=example,DC=com',
      parentId: first.id,
    });
    seedUser({
      id: 'user-1',
      email: 'agent@example.com',
      displayName: 'Agent',
      organizationalUnitId: null,
      isLocalOnly: true,
      entraObjectId: null,
      localPasswordHash: 'hash-must-not-leak',
    });
    const assigned = await service.assignUser(
      { userId: 'user-1', organizationalUnitId: first.id },
      administratorContext,
    );
    expect(assigned).toEqual({
      id: 'user-1',
      email: 'agent@example.com',
      displayName: 'Agent',
      organizationalUnitId: first.id,
    });
    expect(assigned).not.toHaveProperty('localPasswordHash');
    expect(recordUserChange).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        action: auditLogActions.userUpdated,
        entityId: 'user-1',
        metadata: {
          before: { organizationalUnitId: null },
          after: { organizationalUnitId: first.id },
        },
      }),
    );
    const listed = await service.listUsers(first.id);
    // W2.63 (`BA-organizational-units-08`): the list is a page, not an array.
    expect(listed.items.map((user) => user.id)).toEqual(['user-1']);
    expect(listed).toMatchObject({ total: 1, hasMore: false, nextCursor: null });
    const reassigned = await service.assignUser(
      { userId: 'user-1', organizationalUnitId: second.id },
      administratorContext,
    );
    expect(reassigned.organizationalUnitId).toBe(second.id);
    expect((await service.listUsers(first.id)).items).toEqual([]);
    expect((await service.listUsers(second.id)).items).toEqual([reassigned]);
    const detail = await service.getById(second.id);
    expect(detail.users).toEqual([reassigned]);
    expect(detail.userCount).toBe(1);
  });

  it('rejects deleting an OU that still has mapped users', async () => {
    const { service, seedUser } = setup();
    const unit = await service.create({
      name: 'Korisnici',
      type: 'DIRECTORATE',
      distinguishedName: 'OU=Korisnici,DC=example,DC=com',
    });
    seedUser({
      id: 'user-1',
      email: 'agent@example.com',
      displayName: 'Agent',
      organizationalUnitId: unit.id,
      isLocalOnly: false,
      entraObjectId: null,
      localPasswordHash: null,
    });
    await expect(service.delete(unit.id)).rejects.toBeInstanceOf(ConflictException);
    await service.assignUser(
      { userId: 'user-1', organizationalUnitId: null },
      administratorContext,
    );
    await service.delete(unit.id);
    await expect(service.getById(unit.id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
