import type { Prisma } from '../../generated/prisma/client';
import {
  bumpMemberAuthzVersions,
  groupMembershipInvalidationKey,
  groupMembershipInvalidationNamespace,
  readGroupMembershipInvalidationKey,
  scheduleGroupMembershipInvalidation,
} from './group-membership-invalidation';

describe('group membership invalidation intent (W2.43)', () => {
  it('keys the namespace by subject, not by group', () => {
    expect(groupMembershipInvalidationNamespace).toBe(
      'authz.group-membership',
    );
    expect(groupMembershipInvalidationKey('user-1')).toBe('user:user-1');
    expect(readGroupMembershipInvalidationKey('user:user-1')).toBe('user-1');
  });

  it('rejects keys that are not ours instead of guessing a subject', () => {
    expect(readGroupMembershipInvalidationKey('group:group-1')).toBeNull();
    expect(readGroupMembershipInvalidationKey('user:')).toBeNull();
    expect(readGroupMembershipInvalidationKey('user:   ')).toBeNull();
    expect(readGroupMembershipInvalidationKey('')).toBeNull();
    expect(readGroupMembershipInvalidationKey(`user:${'a'.repeat(121)}`)).toBeNull();
  });

  it('schedules the committed revision inside the caller transaction', async () => {
    const schedule = jest.fn().mockResolvedValue({ id: 'outbox-1', created: true });
    const transaction = {} as Prisma.TransactionClient;

    await scheduleGroupMembershipInvalidation({ schedule }, transaction, {
      userId: 'user-1',
      authzVersion: 7,
    });

    expect(schedule).toHaveBeenCalledWith(transaction, {
      namespace: 'authz.group-membership',
      key: 'user:user-1',
      revision: 7,
    });
  });

  it('floors the revision instead of rolling back a committed membership change', async () => {
    const schedule = jest.fn().mockResolvedValue({ id: 'outbox-1', created: true });

    await scheduleGroupMembershipInvalidation({ schedule }, {} as Prisma.TransactionClient, {
      userId: 'user-1',
      authzVersion: 0,
    });
    await scheduleGroupMembershipInvalidation({ schedule }, {} as Prisma.TransactionClient, {
      userId: 'user-2',
      authzVersion: 4.7,
    });

    expect(schedule).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ revision: 1 }));
    expect(schedule).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ revision: 4 }));
  });

  it('records nothing when the writer has no outbox (scripts, unit constructions)', async () => {
    await expect(
      scheduleGroupMembershipInvalidation(undefined, {} as Prisma.TransactionClient, {
        userId: 'user-1',
        authzVersion: 3,
      }),
    ).resolves.toBeUndefined();
  });

  it('bumps every member once and returns the versions it committed', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 2 });
    const findMany = jest.fn().mockResolvedValue([
      { id: 'user-1', authzVersion: 5 },
      { id: 'user-2', authzVersion: 9 },
    ]);
    const transaction = { user: { updateMany, findMany } } as unknown as Prisma.TransactionClient;

    const members = await bumpMemberAuthzVersions(transaction, [
      'user-1',
      'user-2',
      'user-1',
      ' ',
    ]);

    // One statement, ids de-duplicated and trimmed: two members must not bump twice.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['user-1', 'user-2'] } },
      data: { authzVersion: { increment: 1 } },
    });
    expect(members).toEqual([
      { userId: 'user-1', authzVersion: 5 },
      { userId: 'user-2', authzVersion: 9 },
    ]);
  });

  it('bumps nothing when the group has no members', async () => {
    const updateMany = jest.fn();
    const transaction = { user: { updateMany } } as unknown as Prisma.TransactionClient;

    await expect(bumpMemberAuthzVersions(transaction, [])).resolves.toEqual([]);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
