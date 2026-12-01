import { OrganizationalUnitPrincipalInvalidationDispatcher } from './organizational-unit-principal-invalidation.dispatcher';

type Dispatch = (
  namespace: string,
  handler: (event: { id: string; key: string; revision: number }) => Promise<void>,
) => Promise<'idle' | 'succeeded' | 'retry' | 'dead-letter'>;

function createDispatcher(options: {
  event?: { id: string; key: string; revision: number } | null;
  authzVersion?: number | null;
  publishError?: Error;
}) {
  const dispatcherStub: Dispatch = jest.fn(async (_namespace, handler) => {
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
        options.authzVersion === null
          ? null
          : { authzVersion: options.authzVersion ?? 12 },
      ),
    },
  };
  const dispatcher = new OrganizationalUnitPrincipalInvalidationDispatcher(
    { dispatchOne: dispatcherStub } as never,
    { publishCommittedUserInvalidation: publish } as never,
    prisma as never,
  );
  return { dispatcher, dispatcherStub, publish, prisma };
}

describe('OrganizationalUnitPrincipalInvalidationDispatcher (W2.60)', () => {
  it('publishes the version the database holds at delivery time', async () => {
    const { dispatcher, dispatcherStub, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 9 },
      authzVersion: 12,
    });

    await expect(dispatcher.dispatchOne()).resolves.toBe('succeeded');

    expect(dispatcherStub).toHaveBeenCalledWith(
      'authz.organizational-unit',
      expect.any(Function),
    );
    // The payload revision is only audit context; the fence is the committed row.
    expect(publish).toHaveBeenCalledWith('user-1', 12);
  });

  it('lets the outbox retry when Redis refuses the tombstone', async () => {
    const { dispatcher } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 9 },
      publishError: new Error('redis_down'),
    });

    // Throwing (instead of swallowing) is what turns a lost notice into a
    // retried/dead-lettered one.
    await expect(dispatcher.dispatchOne()).rejects.toThrow('redis_down');
  });

  it('drops a message for a user that no longer exists', async () => {
    const { dispatcher, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'user:user-1', revision: 9 },
      authzVersion: null,
    });

    await expect(dispatcher.dispatchOne()).resolves.toBe('succeeded');
    expect(publish).not.toHaveBeenCalled();
  });

  it('dead-letters a key it cannot read instead of retrying it forever', async () => {
    const { dispatcher, publish } = createDispatcher({
      event: { id: 'outbox-1', key: 'group:group-1', revision: 9 },
    });

    await expect(dispatcher.dispatchOne()).rejects.toThrow(
      'OU_PRINCIPAL_INVALIDATION_KEY_INVALID',
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('is idle when the queue holds nothing for this namespace', async () => {
    const { dispatcher, publish } = createDispatcher({ event: null });

    await expect(dispatcher.dispatchOne()).resolves.toBe('idle');
    await expect(dispatcher.drain()).resolves.toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });
});
