import { PrincipalContextInvalidator } from './principal-context-invalidator.service';
import { principalContextVersionKey } from './principal-context.cache';

function createInvalidator(options: { redisStatus?: string; publishThrows?: boolean }) {
  const publish = options.publishThrows === true
    ? jest.fn().mockRejectedValue(new Error('channel_closed'))
    : jest.fn().mockResolvedValue(1);
  const redis = {
    status: options.redisStatus ?? 'ready',
    connect: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    publish,
  };
  const prisma = { user: { update: jest.fn() } };
  return { invalidator: new PrincipalContextInvalidator(prisma as never, redis as never), redis, publish };
}

describe('PrincipalContextInvalidator.publishCommittedUserInvalidation (W2.43)', () => {
  it('writes the committed version pointer and announces the user over Pub/Sub', async () => {
    const { invalidator, redis, publish } = createInvalidator({});

    await invalidator.publishCommittedUserInvalidation('user-1', 7);

    // The pointer carries the version the membership transaction committed, so no
    // second bump can widen the window the commit closed.
    expect(redis.set).toHaveBeenCalledWith(
      principalContextVersionKey('user-1'),
      '7',
      'EX',
      expect.any(Number),
    );
    expect(publish).toHaveBeenCalledWith(
      'servicedesk:auth:socket:invalidate',
      expect.stringContaining('user-1'),
    );
  });

  it('throws instead of pretending when Redis is unreachable, so the outbox retries', async () => {
    const { invalidator } = createInvalidator({ redisStatus: 'reconnecting' });

    await expect(invalidator.publishCommittedUserInvalidation('user-1', 7)).rejects.toThrow(
      'redis_reconnecting',
    );
  });

  it('throws when the socket channel is unavailable, because the notice is the point', async () => {
    const { invalidator } = createInvalidator({ publishThrows: true });

    await expect(invalidator.publishCommittedUserInvalidation('user-1', 7)).rejects.toThrow(
      'socket_invalidation_publish_unavailable',
    );
  });

  it('ignores an empty subject', async () => {
    const { invalidator, redis } = createInvalidator({});

    await expect(invalidator.publishCommittedUserInvalidation('  ', 7)).resolves.toBeUndefined();
    expect(redis.set).not.toHaveBeenCalled();
  });
});
