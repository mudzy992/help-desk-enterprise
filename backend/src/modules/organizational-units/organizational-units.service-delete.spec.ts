import { deleteOrganizationalUnit } from './delete-organizational-unit';
import { OrganizationalUnitsService } from './organizational-units.service';
import { createTestOrganizationalUnitScopeLoader } from './create-test-organizational-unit-scope';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

jest.mock('./delete-organizational-unit', () => ({
  deleteOrganizationalUnit: jest.fn(),
}));


const createScopeLoader = () => createTestOrganizationalUnitScopeLoader();

describe('OrganizationalUnitsService.delete', () => {
  beforeEach(() => jest.mocked(deleteOrganizationalUnit).mockReset());

  it('returns role-removal warnings and publishes the versions the delete committed', async () => {
    // W2.60: the transaction committed these fences; the service only publishes
    // them through the hook it hands to the delete.
    jest.mocked(deleteOrganizationalUnit).mockImplementation(
      async (_prisma, _id, _context, publishPrincipals) => {
        await publishPrincipals?.([
          { userId: 'user-1', authzVersion: 3 },
          { userId: 'user-2', authzVersion: 7 },
        ]);
        return {
          warnings: [{ code: 'ROLE_ASSIGNMENTS_REMOVED', count: 2 }],
          affectedUserIds: ['user-1', 'user-2'],
          committedPrincipals: [
            { userId: 'user-1', authzVersion: 3 },
            { userId: 'user-2', authzVersion: 7 },
          ],
        };
      },
    );
    const notifyUserChanged = jest.fn().mockResolvedValue(undefined);
    const service = new OrganizationalUnitsService(
      {} as never,
      createScopeLoader() as never,
      { notifyUserChanged } as never,
    );
    const response = await service.delete('ou-1', {
      actorUserId: 'admin-1',
      requestId: 'req-1',
    });
    expect(response).toEqual({ warnings: [{ code: 'ROLE_ASSIGNMENTS_REMOVED', count: 2 }] });
    expect(notifyUserChanged.mock.calls).toEqual([
      ['user-1', 3],
      ['user-2', 7],
    ]);
    expect(deleteOrganizationalUnit).toHaveBeenCalledWith(
      expect.anything(),
      'ou-1',
      { actorUserId: 'admin-1', requestId: 'req-1' },
      expect.any(Function),
      undefined,
    );
  });

  it('keeps a committed deletion successful if publishing the invalidation fails', async () => {
    jest.mocked(deleteOrganizationalUnit).mockResolvedValue({
      warnings: [],
      affectedUserIds: ['user-1'],
      committedPrincipals: [{ userId: 'user-1', authzVersion: 2 }],
    });
    const service = new OrganizationalUnitsService(
      {} as never,
      createScopeLoader() as never,
      { notifyUserChanged: jest.fn().mockRejectedValue(new Error('redis unavailable')) } as never,
    );
    // The fence is already committed, so the API must not fail the deletion; the
    // outbox owns the retry of the notice.
    await expect(service.delete('ou-1')).resolves.toEqual({ warnings: [] });
  });
});
