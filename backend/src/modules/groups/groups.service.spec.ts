import { auditLogActions } from '../audit-log/audit-log.constants';
import { authorizationRoleKeys, permissionKeys } from '../authorization/authorization.constants';
import {
  createTestAssignment,
  createTestAuthorizationContext,
} from '../authorization/create-test-authorization-context';
import { recordGroupChange } from './record-group-change';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { GroupsService } from './groups.service';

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

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

describe('GroupsService', () => {
  beforeEach(() => jest.mocked(recordGroupChange).mockClear());

  const now = new Date('2026-01-01T00:00:00.000Z');
  const unit = { id: 'ou-1', ouPath: '/IT' };
  const user = {
    id: 'user-1',
    displayName: 'Agent One',
    email: 'agent@example.com',
    // W2.39: membership eligibility is fail-closed, so every fake user row must
    // carry the lifecycle columns explicitly.
    isActive: true,
    anonymizedAt: null,
    directoryDeactivatedAt: null,
  };
  const groupRecord = {
    id: 'group-1',
    name: 'IT Support',
    key: 'it-support',
    organizationalUnitId: unit.id,
    isFallback: true,
    isProblemGroup: false,
    isCabGroup: false,
    createdAt: now,
    updatedAt: now,
    organizationalUnit: { ouPath: unit.ouPath },
    members: [],
    _count: { members: 0 },
  };

  const createService = (
    invalidateUser = jest.fn().mockResolvedValue(1),
    invalidateUsers = jest.fn().mockResolvedValue(undefined),
    publishScope = jest.fn(),
    cacheInvalidation = { schedule: jest.fn().mockResolvedValue({ id: 'outbox-1', created: true }) },
  ) => {
    const prisma: {
      organizationalUnit: { findUnique: jest.Mock };
      group: {
        findUnique: jest.Mock;
        findMany: jest.Mock;
        count: jest.Mock;
        create: jest.Mock;
        update: jest.Mock;
        updateMany: jest.Mock;
        delete: jest.Mock;
      };
      groupMember: {
        findUnique: jest.Mock;
        create: jest.Mock;
        delete: jest.Mock;
      };
      user: {
        findUnique: jest.Mock;
        update: jest.Mock;
        updateMany: jest.Mock;
        findMany: jest.Mock;
      };
      ticket: { count: jest.Mock };
      $executeRaw: jest.Mock;
      $queryRaw: jest.Mock;
      $transaction: jest.Mock;
    } = {
      organizationalUnit: {
        findUnique: jest.fn().mockResolvedValue(unit),
      },
      group: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn(),
        create: jest.fn().mockResolvedValue({
          id: groupRecord.id,
          name: groupRecord.name,
          key: groupRecord.key,
          organizationalUnitId: groupRecord.organizationalUnitId,
          isFallback: groupRecord.isFallback,
          isProblemGroup: false,
          isCabGroup: false,
        }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        delete: jest.fn(),
      },
      groupMember: {
        findUnique: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        /*
          W2.43: the delete bumps every member's version inside its transaction and
          reads the committed rows back, so the fake answers with a version that
          depends on the id (10 for the first, 11 for the second, ...).
        */
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn(
          async ({ where }: { where: { id: { in: string[] } } }) =>
            where.id.in.map((id, index) => ({ id, authzVersion: 10 + index })),
        ),
        // W2.25: the membership write bumps `authzVersion` inside its transaction.
        // W2.39: the same statement returns the lifecycle columns, so the guard is
        // evaluated on the row that was locked and written.
        update: jest.fn().mockResolvedValue({
          authzVersion: 2,
          isActive: true,
          anonymizedAt: null,
          directoryDeactivatedAt: null,
        }),
      },
      ticket: {
        count: jest.fn().mockResolvedValue(0),
      },
      // W2.13: fallback writes take a per-unit advisory lock inside the
      // transaction; the fake records that it ran and keeps going.
      $executeRaw: jest.fn().mockResolvedValue(0),
      // W2.42 (`BA-groups-07`): the delete locks the group row with `FOR UPDATE`
      // before it counts anything; a row means the group still exists.
      $queryRaw: jest.fn().mockResolvedValue([{ id: groupRecord.id }]),
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) =>
        callback(prisma),
      ),
    };
    // W2.12: the delete guard now counts every relation that points at `Group`.
    // Relations a test does not care about answer "no rows".
    for (const relation of [
      'onCallSchedule',
      'teamsGroupChannel',
      'responseTemplateGroup',
      'routingRule',
      'problemHandoff',
      'ticketParticipant',
      'problem',
      'changeRequest',
      'notification',
      'ticketConfidentialGrant',
      'knowledgeArticle',
      'slaEscalationRule',
      'reportSchedule',
      'assetType',
    ]) {
      (prisma as unknown as Record<string, unknown>)[relation] = {
        count: jest.fn().mockResolvedValue(0),
      };
    }
    prisma.group.findUnique.mockImplementation(async ({ where }: { where: { id?: string; key?: string } }) => {
      if (where.id === groupRecord.id) {
        return groupRecord;
      }
      if (where.key !== undefined) {
        return null;
      }
      return null;
    });
    const authorizationContextLoader = {
      loadBySubjectId: jest.fn().mockResolvedValue(null),
    };
    /*
      W2.25: membership writes bump `authzVersion` in their own transaction, so the
      service publishes what they committed (`notifyUserChanged`) instead of asking
      for a second bump.
    */
    const notifyUserChanged = jest.fn().mockResolvedValue(undefined);
    return {
      service: new GroupsService(
        prisma as never,
        authorizationContextLoader as never,
        { load: async () => { throw new Error('not used'); } } as never,
        { invalidateUser, invalidateUsers, notifyUserChanged } as never,
        { publish: publishScope } as never,
        undefined,
        cacheInvalidation as never,
      ),
      prisma,
      authorizationContextLoader,
      invalidateUser,
      notifyUserChanged,
      invalidateUsers,
      publishScope,
      cacheInvalidation,
    };
  };

  it('creates a group in an existing organizational unit', async () => {
    const { service, prisma, publishScope } = createService();
    const created = await service.create({
      name: 'IT Support',
      organizationalUnitId: unit.id,
      isFallback: true,
    });
    expect(prisma.group.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: 'IT Support',
          organizationalUnitId: unit.id,
          isFallback: true,
        }),
      }),
    );
    expect(created.id).toBe(groupRecord.id);
    expect(created.organizationalUnitPath).toBe(unit.ouPath);
    expect(publishScope).toHaveBeenCalledWith({ organizationalUnitId: unit.id });
    expect(recordGroupChange).toHaveBeenCalledWith(prisma, expect.objectContaining({
      action: auditLogActions.groupCreated,
      entityId: groupRecord.id,
      metadata: expect.objectContaining({
        after: expect.objectContaining({ name: 'IT Support', organizationalUnitId: unit.id }),
      }),
    }));
  });

  it('filters group collections per OU and allows only the explicit unscoped group.manage grant globally', async () => {
    const { service, prisma, authorizationContextLoader } = createService();
    const groupA = {
      ...groupRecord,
      id: 'group-a',
      organizationalUnitId: 'ou-a',
      organizationalUnit: { ouPath: '/A/Team' },
    };
    const groupB = {
      ...groupRecord,
      id: 'group-b',
      key: 'group-b',
      organizationalUnitId: 'ou-b',
      organizationalUnit: { ouPath: '/B/Team' },
    };
    prisma.group.findMany.mockResolvedValue([groupA, groupB]);
    authorizationContextLoader.loadBySubjectId
      .mockResolvedValueOnce(createTestAuthorizationContext({
        assignments: [
          createTestAssignment({
            roleKey: authorizationRoleKeys.admin,
            permissionKeys: [permissionKeys.groupManage],
            organizationalUnitId: 'ou-a',
            organizationalUnitPath: '/A',
          }),
        ],
      }))
      .mockResolvedValueOnce(createTestAuthorizationContext({
        assignments: [
          createTestAssignment({
            roleKey: authorizationRoleKeys.admin,
            permissionKeys: [permissionKeys.groupManage],
          }),
        ],
      }));

    await expect(service.listAccessible({}, 'scoped-admin')).resolves.toMatchObject([
      { id: 'group-a', organizationalUnitId: 'ou-a' },
    ]);
    await expect(service.listAccessible({}, 'global-admin')).resolves.toMatchObject([
      { id: 'group-a', organizationalUnitId: 'ou-a' },
      { id: 'group-b', organizationalUnitId: 'ou-b' },
    ]);
  });

  it('audits only changed fields when a group is updated', async () => {
    const { service, prisma, publishScope } = createService();
    prisma.group.findUnique.mockResolvedValue(groupRecord);
    prisma.group.update.mockResolvedValue({ ...groupRecord, name: 'Updated Support' });
    await service.update(
      groupRecord.id,
      { name: 'Updated Support' },
      { actorUserId: 'admin-1', requestId: 'req-update' },
    );
    expect(publishScope).toHaveBeenCalledWith({ organizationalUnitId: unit.id });
    expect(recordGroupChange).toHaveBeenCalledWith(prisma, expect.objectContaining({
      action: auditLogActions.groupUpdated,
      entityId: groupRecord.id,
      actorUserId: 'admin-1',
      requestId: 'req-update',
      metadata: { before: { name: 'IT Support' }, after: { name: 'Updated Support' } },
    }));
  });

  it('rolls back a group membership change when the audit insert fails', async () => {
    const auditFailure = new Error('audit insert failed');
    let persistedMembership = false;
    const { service, prisma } = createService();
    prisma.group.findUnique.mockResolvedValue(groupRecord);
    prisma.groupMember.findUnique.mockResolvedValue(null);
    prisma.$transaction.mockImplementation(async (callback: (client: unknown) => Promise<unknown>) => {
      let stagedMembership = persistedMembership;
      const transaction = {
        groupMember: {
          create: jest.fn(async () => {
            stagedMembership = true;
            return { id: 'member-1' };
          }),
        },
        user: { update: jest.fn().mockResolvedValue({ authzVersion: 2 }) },
      };
      const result = await callback(transaction);
      persistedMembership = stagedMembership;
      return result;
    });
    jest.mocked(recordGroupChange).mockRejectedValueOnce(auditFailure);

    await expect(service.addMember(groupRecord.id, user.id)).rejects.toBe(auditFailure);
    expect(persistedMembership).toBe(false);
  });

  it('publishes the committed deleted group OU, not a request-supplied scope', async () => {
    const publish = jest.fn();
    const { service, prisma } = createService(jest.fn(), jest.fn(), publish);
    prisma.group.count.mockResolvedValue(2);
    await service.delete(groupRecord.id);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({ organizationalUnitId: unit.id });
  });

  it('never publishes scoped invalidation when group deletion fails', async () => {
    const publish = jest.fn();
    const { service, prisma } = createService(jest.fn(), jest.fn(), publish);
    prisma.group.count.mockResolvedValue(1);
    await expect(service.delete(groupRecord.id)).rejects.toBeInstanceOf(ConflictException);
    expect(publish).not.toHaveBeenCalled();
  });

  it('blocks deleting the only fallback group for an organizational unit', async () => {
    const { service, prisma } = createService();
    prisma.group.count.mockResolvedValue(1);
    await expect(service.delete(groupRecord.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.group.delete).not.toHaveBeenCalled();
  });

  it('blocks deleting a group with active tickets assigned', async () => {
    const { service, prisma } = createService();
    prisma.group.count.mockResolvedValue(2);
    prisma.ticket.count.mockResolvedValue(3);
    await expect(service.delete(groupRecord.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.group.delete).not.toHaveBeenCalled();
  });

  it('previews the delete impact without writing anything (W2.12)', async () => {
    const { service, prisma } = createService();
    prisma.group.count.mockResolvedValue(2);
    prisma.ticket.count.mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    const impact = await service.deleteImpact(groupRecord.id);
    expect(impact.blockers).toEqual([{ kind: 'activeTickets', count: 2 }]);
    expect(impact.detached).toEqual([{ kind: 'closedTickets', count: 5 }]);
    expect(prisma.group.delete).not.toHaveBeenCalled();
    expect(recordGroupChange).not.toHaveBeenCalled();
  });

  it('locks the group row before it counts dependencies (W2.42)', async () => {
    /*
      W2.42 (`BA-groups-07`): `Ticket.assignedGroupId` is `SetNull`, so a count is
      only meaningful once a concurrent assignment cannot commit any more. The lock
      has to come **first**; the count after it sees whatever committed while the
      delete waited.
    */
    const { service, prisma } = createService();
    prisma.group.count.mockResolvedValue(2);

    await service.delete(groupRecord.id);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const lockStatement = String(prisma.$queryRaw.mock.calls[0][0]);
    expect(lockStatement).toContain('FOR UPDATE');
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.ticket.count.mock.invocationCallOrder[0],
    );
    expect(prisma.group.delete).toHaveBeenCalledWith({ where: { id: groupRecord.id } });
  });

  it('refuses the delete when an assignment committed while the lock was awaited (W2.42)', async () => {
    const { service, prisma } = createService();
    prisma.group.count.mockResolvedValue(2);
    // The ticket that was assigned while this transaction waited for the row lock.
    prisma.$queryRaw.mockImplementation(async () => {
      prisma.ticket.count.mockResolvedValue(1);
      return [{ id: groupRecord.id }];
    });

    await expect(service.delete(groupRecord.id)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.group.delete).not.toHaveBeenCalled();
  });

  it('answers not found when the group disappeared before the lock (W2.42)', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([]);

    await expect(service.delete(groupRecord.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.group.delete).not.toHaveBeenCalled();
  });

  it('invalidates every member after an audited group deletion (W2.43: with the committed version)', async () => {
    const invalidateUsers = jest.fn().mockResolvedValue(undefined);
    const { service, prisma, notifyUserChanged, cacheInvalidation } = createService(
      jest.fn(),
      invalidateUsers,
    );
    prisma.group.count.mockResolvedValue(2);
    prisma.group.findUnique.mockResolvedValue({
      ...groupRecord,
      members: [
        { id: 'member-1', userId: 'user-1', createdAt: now, user },
        { id: 'member-2', userId: 'user-2', createdAt: now, user },
      ],
      _count: { members: 2 },
    });
    await service.delete(groupRecord.id, { actorUserId: 'admin-1', requestId: 'req-1' });
    expect(prisma.group.delete).toHaveBeenCalledWith({ where: { id: groupRecord.id } });
    expect(recordGroupChange).toHaveBeenCalledWith(prisma, expect.objectContaining({
      action: auditLogActions.groupDeleted,
      entityId: groupRecord.id,
      metadata: expect.objectContaining({ before: expect.objectContaining({ memberCount: 2 }) }),
    }));
    /*
      W2.43: the versions were bumped by the delete's own transaction, so the fast
      path publishes those versions instead of bumping a second time, and nothing
      depends on it: one durable message per member was committed with the delete.
    */
    expect(notifyUserChanged).toHaveBeenNthCalledWith(1, 'user-1', 10);
    expect(notifyUserChanged).toHaveBeenNthCalledWith(2, 'user-2', 11);
    expect(invalidateUsers).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['user-1', 'user-2'] } },
      data: { authzVersion: { increment: 1 } },
    });
    expect(cacheInvalidation.schedule).toHaveBeenCalledTimes(2);
    expect(cacheInvalidation.schedule).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        namespace: 'authz.group-membership',
        key: 'user:user-1',
        revision: 10,
      }),
    );
    expect(cacheInvalidation.schedule).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ key: 'user:user-2', revision: 11 }),
    );
  });

  it('adds and removes a group member', async () => {
    const { service, prisma, publishScope } = createService();
    prisma.groupMember.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'member-1' });
    const withMember = {
      ...groupRecord,
      members: [
        {
          id: 'member-1',
          userId: user.id,
          createdAt: now,
          user,
        },
      ],
      _count: { members: 1 },
    };
    prisma.group.findUnique
      .mockResolvedValueOnce(groupRecord)
      .mockResolvedValueOnce(withMember)
      .mockResolvedValueOnce(withMember)
      .mockResolvedValueOnce(groupRecord);
    const context = { actorUserId: 'admin-1', requestId: 'req-1' };
    const added = await service.addMember(groupRecord.id, user.id, context);
    expect(added.members).toHaveLength(1);
    expect(recordGroupChange).toHaveBeenCalledWith(prisma, expect.objectContaining({
      action: auditLogActions.groupMemberAdded,
      entityId: groupRecord.id,
      actorUserId: 'admin-1',
      requestId: 'req-1',
      organizationalUnitId: unit.id,
      metadata: { userId: user.id, membership: 'added' },
    }));
    const removed = await service.removeMember(groupRecord.id, user.id, context);
    expect(removed.members).toHaveLength(0);
    expect(publishScope).toHaveBeenCalledTimes(2);
    expect(publishScope).toHaveBeenNthCalledWith(1, { organizationalUnitId: unit.id });
    expect(publishScope).toHaveBeenNthCalledWith(2, { organizationalUnitId: unit.id });
    expect(recordGroupChange).toHaveBeenCalledWith(prisma, expect.objectContaining({
      action: auditLogActions.groupMemberRemoved,
      entityId: groupRecord.id,
      metadata: { userId: user.id, membership: 'removed' },
    }));
  });

  it('commits a durable invalidation with the membership it grants (W2.43)', async () => {
    /*
      W2.43 (`BA-groups-08`): the fast `notifyUserChanged` call can be lost (Redis
      down, process restart, swallowed error). The message that actually guarantees
      delivery is scheduled **inside** the transaction that bumped the version, so a
      rollback takes the intent with it and a crash cannot leave it unqueued.
    */
    const { service, prisma, cacheInvalidation } = createService();
    prisma.groupMember.findUnique.mockResolvedValueOnce(null);

    await service.addMember(groupRecord.id, user.id);

    expect(cacheInvalidation.schedule).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        namespace: 'authz.group-membership',
        key: `user:${user.id}`,
        revision: 2,
      }),
    );
  });

  it('commits a durable invalidation with the membership it revokes (W2.43)', async () => {
    const { service, prisma, cacheInvalidation } = createService();
    prisma.groupMember.findUnique.mockResolvedValueOnce({ id: 'member-1' });

    await service.removeMember(groupRecord.id, user.id);

    expect(cacheInvalidation.schedule).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        namespace: 'authz.group-membership',
        key: `user:${user.id}`,
        revision: 2,
      }),
    );
  });

  it('does not schedule an invalidation for a rejected membership change (W2.43)', async () => {
    const { service, prisma, cacheInvalidation } = createService();
    // The membership already exists: the add is a 409 and writes nothing.
    prisma.groupMember.findUnique.mockResolvedValueOnce({ id: 'member-1' });

    await expect(service.addMember(groupRecord.id, user.id)).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(cacheInvalidation.schedule).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('drops the cached authorization data of the member whose access changed', async () => {
    /*
      Phase 2.2 (plan §2.2): group membership feeds the principal context, so every
      membership change has to invalidate exactly that member.

      W2.25 (`BA-groups-02`): the invalidation is now a *notification*, not a second
      bump — the write already incremented `authzVersion` inside its transaction, and
      the service has to publish that committed version so the cache pointer and the
      socket notice agree with what the database says.
    */
    const { service, prisma, invalidateUser, notifyUserChanged } = createService();
    prisma.groupMember.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'member-1' });
    const withMember = {
      ...groupRecord,
      members: [
        { id: 'member-1', userId: user.id, createdAt: now, user },
      ],
      _count: { members: 1 },
    };
    prisma.group.findUnique
      .mockResolvedValueOnce(groupRecord)
      .mockResolvedValueOnce(withMember)
      .mockResolvedValueOnce(withMember)
      .mockResolvedValueOnce(groupRecord);

    await service.addMember(groupRecord.id, user.id);
    expect(notifyUserChanged).toHaveBeenCalledTimes(1);
    expect(notifyUserChanged).toHaveBeenCalledWith(user.id, 2);
    // No second bump: the transaction already committed the version.
    expect(invalidateUser).not.toHaveBeenCalled();

    await service.removeMember(groupRecord.id, user.id);
    expect(notifyUserChanged).toHaveBeenCalledTimes(2);
    expect(notifyUserChanged).toHaveBeenLastCalledWith(user.id, 2);
    expect(invalidateUser).not.toHaveBeenCalled();
  });

  it('does not invalidate when the membership change was rejected', async () => {
    const { service, prisma, invalidateUser, notifyUserChanged } = createService();
    prisma.group.findUnique.mockResolvedValue(groupRecord);
    prisma.groupMember.findUnique.mockResolvedValue({ id: 'member-1' });
    await expect(service.addMember(groupRecord.id, user.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(invalidateUser).not.toHaveBeenCalled();
    expect(notifyUserChanged).not.toHaveBeenCalled();
  });

  it('maps a lost membership-add race to a stable 409, not a 500 (W2.41)', async () => {
    /*
      W2.41 (`BA-groups-06`): the existence check is read-before-write, so two
      concurrent adds both see "no membership" and the second one loses the unique
      index. The client must get the same 409 as a plain duplicate — not a 500 it
      cannot interpret, and not a second audit row (the transaction rolled back).
    */
    const { service, prisma, notifyUserChanged } = createService();
    prisma.group.findUnique.mockResolvedValue(groupRecord);
    prisma.groupMember.findUnique.mockResolvedValue(null);
    prisma.groupMember.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed on the fields: (`groupId`,`userId`)'), {
        code: 'P2002',
        meta: { target: ['groupId', 'userId'], modelName: 'GroupMember' },
      }),
    );

    const error = await service
      .addMember(groupRecord.id, user.id, { actorUserId: 'admin-1', requestId: 'req-1' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'MEMBER_ALREADY_EXISTS',
    });
    expect(recordGroupChange).not.toHaveBeenCalled();
    expect(notifyUserChanged).not.toHaveBeenCalled();
  });

  it('maps a concurrently deleted membership to 404, not a 500 (W2.41)', async () => {
    const { service, prisma } = createService();
    prisma.group.findUnique.mockResolvedValue(groupRecord);
    prisma.groupMember.findUnique.mockResolvedValue({ id: 'member-1' });
    prisma.groupMember.delete.mockRejectedValueOnce(
      Object.assign(new Error('An operation failed because it depends on one or more records that were required but not found.'), {
        code: 'P2025',
        meta: { modelName: 'GroupMember' },
      }),
    );

    const error = await service
      .removeMember(groupRecord.id, user.id, { actorUserId: 'admin-1', requestId: 'req-1' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({ code: 'MEMBER_NOT_FOUND' });
    expect(recordGroupChange).not.toHaveBeenCalled();
  });

  it('maps a lost group-key race on create to 409 DUPLICATE_KEY (W2.41)', async () => {
    const { service, prisma } = createService();
    // Every attempt loses the key race, so the bounded retry is exhausted and the
    // domain mapping has to produce the stable conflict instead of a 500.
    prisma.group.findUnique.mockResolvedValue(null);
    prisma.group.create.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed on the fields: (`key`)'), {
        code: 'P2002',
        meta: { target: ['key'], modelName: 'Group' },
      }),
    );

    const error = await service
      .create({ name: 'IT Support', organizationalUnitId: unit.id })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({ code: 'DUPLICATE_KEY' });
  });

  it('maps missing groups to not found', async () => {
    const { service, prisma } = createService();
    prisma.group.findUnique.mockResolvedValue(null);
    await expect(service.getById('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
