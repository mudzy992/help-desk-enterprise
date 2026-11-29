import type { Prisma } from '../../generated/prisma/client';
import {
  bumpUserAuthzVersion,
  readUserPrincipalInvalidationKey,
  scheduleUserPrincipalInvalidation,
  userPrincipalInvalidationKey,
  userPrincipalInvalidationNamespace,
} from './user-principal-invalidation';

describe('user principal invalidation intent (W2.44)', () => {
  it('names a namespace and a per-account key', () => {
    expect(userPrincipalInvalidationNamespace).toBe('authz.user');
    expect(userPrincipalInvalidationKey('user-1')).toBe('user:user-1');
    expect(readUserPrincipalInvalidationKey('user:user-1')).toBe('user-1');
    expect(readUserPrincipalInvalidationKey('group:group-1')).toBeNull();
    expect(readUserPrincipalInvalidationKey('user:')).toBeNull();
  });

  it('schedules the committed revision inside the caller transaction', async () => {
    const schedule = jest.fn().mockResolvedValue({ id: 'outbox-1', created: true });
    const transaction = {} as Prisma.TransactionClient;

    await scheduleUserPrincipalInvalidation({ schedule }, transaction, {
      userId: 'user-1',
      authzVersion: 5,
    });

    expect(schedule).toHaveBeenCalledWith(transaction, {
      namespace: 'authz.user',
      key: 'user:user-1',
      revision: 5,
    });
  });

  it('floors the revision and skips a writer without the outbox', async () => {
    const schedule = jest.fn().mockResolvedValue({ id: 'outbox-1', created: true });

    await scheduleUserPrincipalInvalidation({ schedule }, {} as Prisma.TransactionClient, {
      userId: 'user-1',
      authzVersion: 0,
    });
    await expect(
      scheduleUserPrincipalInvalidation(undefined, {} as Prisma.TransactionClient, {
        userId: 'user-1',
        authzVersion: 3,
      }),
    ).resolves.toBeUndefined();

    expect(schedule).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ revision: 1 }));
  });

  it('bumps inside the transaction and returns the committed version', async () => {
    const update = jest.fn().mockResolvedValue({ authzVersion: 8 });
    const transaction = { user: { update } } as unknown as Prisma.TransactionClient;

    await expect(bumpUserAuthzVersion(transaction, 'user-1')).resolves.toBe(8);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { authzVersion: { increment: 1 } },
      select: { authzVersion: true },
    });
  });

  it('answers null for a row that is already gone, but rethrows anything else', async () => {
    const missing = {
      user: { update: jest.fn().mockRejectedValue({ code: 'P2025' }) },
    } as unknown as Prisma.TransactionClient;
    await expect(bumpUserAuthzVersion(missing, 'user-1')).resolves.toBeNull();

    const broken = {
      user: { update: jest.fn().mockRejectedValue(new Error('deadlock')) },
    } as unknown as Prisma.TransactionClient;
    await expect(bumpUserAuthzVersion(broken, 'user-1')).rejects.toThrow('deadlock');
  });
});
