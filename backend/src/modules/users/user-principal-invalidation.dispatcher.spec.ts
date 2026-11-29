import { UserPrincipalInvalidationDispatcher } from './user-principal-invalidation.dispatcher';

function createDispatcher(options: {
  event?: { id: string; key: string; revision: number } | null;
  authzVersion?: number | null;
  publishError?: Error;
}) {
  const dispatchOne = jest.fn(async (
    _namespace: string,
    handler: (event: { id: string; key: string; revision: number }) => Promise<void>,
  ) => {
    if (options.event === null || options.event === undefined) return 'idle';
    await handler(options.event);
    return 'succeeded';
  });
  const publish = jest.fn(async () => {
    if (options.publishError !== undefined) throw options.publishError;
  });
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(
        options.authzVersion === null ? null : { authzVersion: options.authzVersion ?? 11 },
      ),
    },
  };
  return {
    dispatcher: new UserPrincipalInvalidationDispatcher(
      { dispatchOne } as never,
      { publishCommittedUserInvalidation: publish } as never,
      prisma as never,
    ),
    dispatchOne,
    publish,
  };
}

describe('UserPrincipalInvalidationDispatcher (W2.44)', () => {
  it('publishes the version the row holds at delivery time', async () => {
    const { dispatcher, dispatchOne, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 4 },
      authzVersion: 11,
    });

    await expect(dispatcher.dispatchOne()).resolves.toBe('succeeded');
    expect(dispatchOne).toHaveBeenCalledWith('authz.user', expect.any(Function));
    expect(publish).toHaveBeenCalledWith('user-1', 11);
  });

  it('drops the pointer when the account was deleted after the bump', async () => {
    const { dispatcher, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 4 },
      authzVersion: null,
    });

    await expect(dispatcher.dispatchOne()).resolves.toBe('succeeded');
    // `null` means "delete the pointer", not "nothing to do".
    expect(publish).toHaveBeenCalledWith('user-1', null);
  });

  it('lets the outbox retry when Redis refuses the publish', async () => {
    const { dispatcher } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 4 },
      publishError: new Error('redis_down'),
    });

    await expect(dispatcher.dispatchOne()).rejects.toThrow('redis_down');
  });

  it('dead-letters a key it cannot read', async () => {
    const { dispatcher, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'nonsense', revision: 4 },
    });

    await expect(dispatcher.dispatchOne()).rejects.toThrow(
      'USER_PRINCIPAL_INVALIDATION_KEY_INVALID',
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('is idle when the namespace is empty', async () => {
    const { dispatcher, publish } = createDispatcher({ event: null });
    await expect(dispatcher.dispatchOne()).resolves.toBe('idle');
    await expect(dispatcher.drain()).resolves.toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });
});
