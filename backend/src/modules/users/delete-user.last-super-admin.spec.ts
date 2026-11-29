jest.mock(
  './record-user-change',
  () => {
    // W2.37d: validate against the real audit policy instead of silencing it.
    const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
    return {
      recordUserChange: jest.fn(
        createAuditWriterDouble(
          'recordUserChange',
          jest.requireActual('./record-user-change').recordUserChange,
        ).run,
      ),
    };
  },
  { virtual: true },
);

import { deleteUser } from './delete-user';

describe('deleteUser SuperAdmin invariant (5.2.1 M3 B5)', () => {
  it('rejects deleting the final active SuperAdmin before any row is removed', async () => {
    const deleteUserRow = jest.fn();
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      // W2.46: total requested-ticket count is its own query (0 keeps this case focused).
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'last-super-admin-role' })
          .mockResolvedValueOnce(null),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'admin-1',
          isActive: true,
          isLocalOnly: true,
          displayName: 'Admin',
          email: 'admin@example.test',
          organizationalUnitId: null,
          _count: { assignedTickets: 0, requestedTickets: 0 },
        }),
        delete: deleteUserRow,
      },
    };
    const prisma = {
      $transaction: jest.fn(async (operation: (client: unknown) => Promise<unknown>) =>
        operation(transaction),
      ),
    };
    const invalidatePrincipal = jest.fn();

    await expect(deleteUser(prisma as never, 'admin-1', invalidatePrincipal)).rejects.toMatchObject({
      code: 'LAST_SUPER_ADMIN_REQUIRED',
    });

    expect(transaction.$executeRaw).toHaveBeenCalledTimes(1);
    expect(deleteUserRow).not.toHaveBeenCalled();
    expect(invalidatePrincipal).not.toHaveBeenCalled();
  });
});
