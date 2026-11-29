jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('../../common/cache/scope-catalog-cache', () => ({ invalidateActorGroupsCache: jest.fn() }));
jest.mock('./load-group-record', () => ({ loadGroupRecord: jest.fn() }));
jest.mock('./assert-group-deletable', () => ({ assertGroupDeletable: jest.fn() }));
jest.mock('./with-group-fallback-lock', () => ({
  withGroupFallbackLock: (_client: unknown, _unit: unknown, run: () => Promise<unknown>) => run(),
}));

import { assertGroupDeletable } from './assert-group-deletable';
import { deleteGroup } from './delete-group';
import { loadGroupRecord } from './load-group-record';

/**
 * W2.37c: every other group-delete spec mocks `recordGroupChange`, so the audit
 * policy never ran in a test and `AUDIT_METADATA_FIELD_NOT_ALLOWED:
 * group.deleted:dependencies` reached production — deleting **any** group answered
 * 500. This spec runs the real writer (`recordGroupChange` → `appendAuditLog` →
 * `prepareAuditEntry`), so a metadata key that the registry does not allow fails
 * here instead of on the operator's screen.
 */
describe('deleteGroup audit policy (W2.37c)', () => {
  const group = {
    id: 'group-1',
    name: 'Support',
    key: 'support',
    organizationalUnitId: 'ou-1',
    isFallback: false,
    isProblemGroup: false,
    isCabGroup: false,
    members: [{ userId: 'user-1' }],
  };

  function createPrisma() {
    const auditCreate = jest.fn().mockResolvedValue({});
    const prisma = {
      $transaction: async (run: (transaction: unknown) => Promise<unknown>) =>
        run(prisma),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'group-1' }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      group: {
        delete: jest.fn().mockResolvedValue(group),
      },
      auditLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: auditCreate,
      },
      // W2.43: the delete bumps every member's `authzVersion` in its own transaction.
      user: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'user-1', authzVersion: 4 }]),
      },
    };
    return { prisma, auditCreate };
  }

  beforeEach(() => {
    jest.mocked(loadGroupRecord).mockResolvedValue(group as never);
    jest.mocked(assertGroupDeletable).mockResolvedValue({
      blockers: [],
      detached: [{ kind: 'memberships', count: 1 }],
      cascaded: [],
    } as never);
  });

  it('writes the dependency inventory the audit registry allows', async () => {
    const { prisma, auditCreate } = createPrisma();

    await expect(
      deleteGroup(prisma as never, group.id, { actorUserId: 'admin-1', requestId: 'req-1' }),
    ).resolves.toMatchObject({
      organizationalUnitId: group.organizationalUnitId,
      impact: { detached: [{ kind: 'memberships', count: 1 }] },
    });

    expect(auditCreate).toHaveBeenCalledTimes(1);
    const entry = auditCreate.mock.calls[0][0] as {
      data: { action: string; metadata: Record<string, unknown> };
    };
    expect(entry.data.action).toBe('group.deleted');
    expect(entry.data.metadata).toEqual({
      before: expect.objectContaining({ name: 'Support', memberCount: 1 }),
      dependencies: { blocked: [], detached: [{ kind: 'memberships', count: 1 }], cascaded: [] },
    });
  });
});
