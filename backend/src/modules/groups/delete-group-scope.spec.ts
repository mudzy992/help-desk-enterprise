jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('../../common/cache/scope-catalog-cache', () => ({ invalidateActorGroupsCache: jest.fn() }));
jest.mock('./record-group-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordGroupChange: jest.fn(
      createAuditWriterDouble(
        'recordGroupChange',
        jest.requireActual('./record-group-change').recordGroupChange,
      ).run,
    ),
  };
});
jest.mock('./assert-group-deletable', () => ({
  assertGroupDeletable: jest
    .fn()
    .mockResolvedValue({ blockers: [], detached: [], cascaded: [] }),
}));
jest.mock('./load-group-record', () => ({ loadGroupRecord: jest.fn() }));

import { invalidateActorGroupsCache } from '../../common/cache/scope-catalog-cache';
import { recordGroupChange } from './record-group-change';
import { loadGroupRecord } from './load-group-record';
import { deleteGroup } from './delete-group';

const group = {
  id: 'group-1', name: 'Support', key: 'support', organizationalUnitId: 'ou-trusted',
  isFallback: false, isProblemGroup: false, isCabGroup: false,
  members: [{ userId: 'user-1' }],
};

describe('group deletion scope for a future scoped invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(loadGroupRecord).mockResolvedValue(group as never);
  });

  it('returns the deleted group scope from the committed transaction', async () => {
    const transaction = {
      group: { delete: jest.fn().mockResolvedValue({}) },
      // W2.42: the delete locks the group row before counting (`FOR UPDATE`).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'group-1' }]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      // W2.43: the delete bumps every member's `authzVersion` in its own transaction.
      user: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'user-1', authzVersion: 4 }]),
      },
    };
    const prisma = { $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(transaction)) };
    const outcome = await deleteGroup(prisma as never, 'group-1');
    expect(loadGroupRecord).toHaveBeenCalledWith(transaction, 'group-1');
    expect(recordGroupChange).toHaveBeenCalledWith(transaction, expect.objectContaining({ organizationalUnitId: 'ou-trusted' }));
    expect(outcome).toEqual({
      affectedUserIds: ['user-1'],
      organizationalUnitId: 'ou-trusted',
      impact: { blockers: [], detached: [], cascaded: [] },
      members: [{ userId: 'user-1', authzVersion: 4 }],
    });
    expect(invalidateActorGroupsCache).toHaveBeenCalledTimes(1);
  });

  it('does not return a scope or invalidate cache if the transaction fails to commit', async () => {
    const transaction = {
      group: { delete: jest.fn().mockResolvedValue({}) },
      // W2.42: the delete locks the group row before counting (`FOR UPDATE`).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'group-1' }]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      // W2.43: the delete bumps every member's `authzVersion` in its own transaction.
      user: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'user-1', authzVersion: 4 }]),
      },
    };
    const prisma = { $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      await fn(transaction);
      throw new Error('commit failed');
    }) };
    await expect(deleteGroup(prisma as never, 'group-1')).rejects.toThrow('commit failed');
    expect(invalidateActorGroupsCache).not.toHaveBeenCalled();
  });
});
