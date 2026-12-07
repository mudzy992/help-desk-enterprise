import { createHmac } from 'node:crypto';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { deleteUser } from './delete-user';

jest.mock('./record-user-change', () => {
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
});

import { recordUserChange } from './record-user-change';
import { recordedAuditRows, resetAuditWriterDoubles } from '../../test-support/audit-writer-double';
import { userDeleteRestrictiveRelations } from './user-delete-dependencies';
import { UsersError } from './users.error';

describe('deleteUser', () => {
  beforeEach(() => {
    jest.mocked(recordUserChange).mockClear();
    // The double accumulates the rows the real writer would have committed.
    resetAuditWriterDoubles();
  });

  it('audits user removal in the deletion transaction without password fields', async () => {
    const user = {
      id: 'user-1',
      displayName: 'Agent One',
      email: 'agent@example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      _count: { assignedTickets: 0, requestedTickets: 0 },
    };
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        // W2.44: the version is bumped before the row goes (nothing to bump after).
        update: jest.fn().mockResolvedValue({ authzVersion: 2 }),
        delete: jest.fn().mockResolvedValue(user),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    const invalidatePrincipal = jest.fn().mockResolvedValue(null);
    await deleteUser(
      prisma as never,
      'user-1',
      invalidatePrincipal,
      { actorUserId: 'admin-1', requestId: 'req-1' },
    );
    expect(recordUserChange).toHaveBeenCalledWith(transaction, expect.objectContaining({
      action: auditLogActions.userDeleted,
      entityId: 'user-1',
      actorUserId: 'admin-1',
      requestId: 'req-1',
      organizationalUnitId: 'ou-1',
      // W2.47 (`BA-users-09`): no name and no e-mail in the deletion entry.
      metadata: {
        before: {
          isActive: true,
          isLocalOnly: false,
          organizationalUnitId: 'ou-1',
        },
        subject: {
          fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
          scheme: expect.stringMatching(/^(hmac-sha256:privacy-tombstone:v2|sha256:user-id)$/),
        },
        retention: {
          category: 'audit',
          directIdentifiers: 'excluded',
          legalBasis: 'zzlp-6-1-c-account-administration',
          redaction: 'privacy_erasure',
        },
      },
    }));
    expect(JSON.stringify(jest.mocked(recordUserChange).mock.calls)).not.toContain('passwordHash');
    /*
      The double runs the real writer, so these are the rows that would be committed: the identity
      of the deleted account is present only as a pseudonym, and the name never reaches the chain.
    */
    const [deletionRow] = recordedAuditRows('recordUserChange');
    const persisted = JSON.stringify(deletionRow.metadata);
    expect(persisted).not.toContain('agent@example.com');
    expect(persisted).not.toContain('Agent One');
    expect(persisted).not.toContain('[PSEUDONYMIZED]');
    expect(deletionRow.action).toBe('user.deleted');
    expect(transaction.user.delete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
    // W2.44: the committed version travels with the hook call.
    expect(invalidatePrincipal).toHaveBeenCalledWith('user-1', 2);
  });

  it('writes the erasure fingerprint (not the e-mail) when the privacy key is configured', async () => {
    const previous = process.env.PRIVACY_TOMBSTONE_KEY;
    process.env.PRIVACY_TOMBSTONE_KEY = 'w247-delete-audit-test-key';
    try {
      const user = {
        id: 'user-1',
        email: 'Agent.One@Example.com',
        isActive: true,
        isLocalOnly: false,
        organizationalUnitId: 'ou-1',
        _count: { assignedTickets: 0, requestedTickets: 0 },
      };
      const transaction = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        ticket: { count: jest.fn().mockResolvedValue(0) },
        userRole: { findFirst: jest.fn().mockResolvedValue(null) },
        knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
        user: {
          findUnique: jest.fn().mockResolvedValue(user),
          update: jest.fn().mockResolvedValue({ authzVersion: 2 }),
          delete: jest.fn().mockResolvedValue(user),
        },
      };
      const prisma = {
        $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
      };
      await deleteUser(prisma as never, 'user-1');
      const [row] = recordedAuditRows('recordUserChange');
      // Same HMAC the privacy erasure writes as the e-mail tombstone.
      const tombstone = createHmac('sha256', Buffer.from('w247-delete-audit-test-key', 'utf8'))
        .update('email:agent.one@example.com')
        .digest('hex');
      expect(row.metadata).toMatchObject({
        subject: { fingerprint: tombstone, scheme: 'hmac-sha256:privacy-tombstone:v2' },
      });
      expect(JSON.stringify(row.metadata)).not.toContain('agent.one');
    } finally {
      if (previous === undefined) delete process.env.PRIVACY_TOMBSTONE_KEY;
      else process.env.PRIVACY_TOMBSTONE_KEY = previous;
    }
  });

  it('does not delete or invalidate a user when the audit insert fails', async () => {
    const auditFailure = new Error('audit insert failed');
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          displayName: 'Agent One',
          email: 'agent@example.com',
          isActive: true,
          isLocalOnly: true,
          organizationalUnitId: null,
          _count: { assignedTickets: 0, requestedTickets: 0 },
        }),
        delete: jest.fn(),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    const invalidatePrincipal = jest.fn();
    jest.mocked(recordUserChange).mockRejectedValueOnce(auditFailure);

    await expect(deleteUser(prisma as never, 'user-1', invalidatePrincipal)).rejects.toBe(auditFailure);
    expect(transaction.user.delete).not.toHaveBeenCalled();
    expect(invalidatePrincipal).not.toHaveBeenCalled();
  });

  it('repairs the rating totals of the articles the removed votes no longer rate', async () => {
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      // W7.81: only rated votes change `ratingCount`/`ratingSum`; thumbs-only votes are not collected.
      knowledgeFeedback: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { articleId: 'article-a' },
            { articleId: 'article-b' },
            { articleId: 'article-a' },
          ]),
        aggregate: jest
          .fn()
          .mockImplementation(async (args: { where: { articleId: string } }) =>
            args.where.articleId === 'article-a'
              ? { _count: { rating: 1 }, _sum: { rating: 5 } }
              : { _count: { rating: 0 }, _sum: { rating: null } },
          ),
      },
      knowledgeArticle: { update: jest.fn().mockResolvedValue(undefined) },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          displayName: 'Agent One',
          email: 'agent@example.com',
          isActive: true,
          isLocalOnly: false,
          organizationalUnitId: null,
          _count: { assignedTickets: 0, requestedTickets: 0 },
        }),
        // W2.44: the version is bumped before the row goes (nothing to bump after).
        update: jest.fn().mockResolvedValue({ authzVersion: 2 }),
        delete: jest.fn().mockResolvedValue(undefined),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };

    await deleteUser(prisma as never, 'user-1');

    // The votes leave with the account, so the articles they rated are recounted — once each, after the delete.
    expect(transaction.knowledgeFeedback.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', rating: { not: null } },
      select: { articleId: true },
      distinct: ['articleId'],
    });
    expect(transaction.user.delete).toHaveBeenCalledTimes(1);
    expect(transaction.knowledgeArticle.update).toHaveBeenCalledTimes(2);
    expect(transaction.knowledgeArticle.update).toHaveBeenCalledWith({
      where: { id: 'article-a' },
      data: { ratingCount: 1, ratingSum: 5 },
    });
    expect(transaction.knowledgeArticle.update).toHaveBeenCalledWith({
      where: { id: 'article-b' },
      data: { ratingCount: 0, ratingSum: 0 },
    });
    expect(transaction.user.delete.mock.invocationCallOrder[0]).toBeLessThan(
      transaction.knowledgeArticle.update.mock.invocationCallOrder[0],
    );
  });

  it('blocks deleting the only active SuperAdmin', async () => {
    const deleteUserRow = jest.fn();
    const roleFindFirst = jest
      .fn()
      .mockResolvedValueOnce({ id: 'super-role-1' })
      .mockResolvedValueOnce(null);
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: roleFindFirst },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          displayName: 'Admin',
          email: 'admin@example.com',
          isActive: true,
          isLocalOnly: true,
          organizationalUnitId: null,
          _count: { assignedTickets: 0, requestedTickets: 0 },
        }),
        delete: deleteUserRow,
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };

    await expect(deleteUser(prisma as never, 'user-1')).rejects.toMatchObject({
      code: 'LAST_SUPER_ADMIN_REQUIRED',
    });
    expect(deleteUserRow).not.toHaveBeenCalled();
    expect(recordUserChange).not.toHaveBeenCalled();
  });

  it('does not audit or delete a user with open tickets', async () => {
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          _count: { assignedTickets: 1, requestedTickets: 0 },
        }),
        delete: jest.fn(),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    await expect(deleteUser(prisma as never, 'user-1')).rejects.toMatchObject({
      code: 'HAS_OPEN_TICKETS',
    });
    expect(recordUserChange).not.toHaveBeenCalled();
    expect(transaction.user.delete).not.toHaveBeenCalled();
  });
});

/**
 * W2.46 (`BA-users-08`): every relation PostgreSQL would refuse the delete through gets a fixture.
 * Each case asserts the domain 409 `DELETE_RESTRICTED` with its count, and that nothing was written
 * — no audit entry, no version bump and no delete — so the operator never sees a half-applied
 * removal or a raw `P2003`.
 */
describe('deleteUser restrictive relations (W2.46)', () => {
  beforeEach(() => {
    jest.mocked(recordUserChange).mockClear();
    // The double accumulates the rows the real writer would have committed.
    resetAuditWriterDoubles();
  });

  it.each(
    userDeleteRestrictiveRelations.map((relation) => [relation.model, relation.userField, relation.kind] as const),
  )('refuses the delete when %s holds rows', async (_model, userField, kind) => {
    const user = {
      id: 'user-1',
      displayName: 'Historical Agent',
      email: 'history@example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      _count: {
        assignedTickets: 0,
        requestedTickets: 0,
        // `requestedTickets` is counted separately, so it must not be set here.
        ...(kind === 'requestedTickets' ? {} : { [userField]: 2 }),
      },
    };
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        update: jest.fn().mockResolvedValue({ authzVersion: 2 }),
        delete: jest.fn().mockResolvedValue(user),
      },
    };
    transaction.ticket.count.mockResolvedValue(kind === 'requestedTickets' ? 2 : 0);
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };

    await expect(deleteUser(prisma as never, 'user-1')).rejects.toMatchObject({
      code: 'DELETE_RESTRICTED',
      details: { blockers: [{ kind, count: 2 }] },
    });

    expect(recordUserChange).not.toHaveBeenCalled();
    expect(transaction.user.update).not.toHaveBeenCalled();
    expect(transaction.user.delete).not.toHaveBeenCalled();
  });

  it('keeps the actionable open-ticket code when open tickets are the reason', async () => {
    const user = {
      id: 'user-1',
      displayName: 'Busy Agent',
      email: 'busy@example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      _count: { assignedTickets: 1, requestedTickets: 0 },
    };
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // W2.46: the total requested-ticket count comes from its own query.
      ticket: { count: jest.fn().mockResolvedValue(0) },
      userRole: { findFirst: jest.fn().mockResolvedValue(null) },
      knowledgeFeedback: { findMany: jest.fn().mockResolvedValue([]) },
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };

    await expect(deleteUser(prisma as never, 'user-1')).rejects.toBeInstanceOf(UsersError);
    await expect(deleteUser(prisma as never, 'user-1')).rejects.toMatchObject({ code: 'HAS_OPEN_TICKETS' });
    expect(recordUserChange).not.toHaveBeenCalled();
  });
});
