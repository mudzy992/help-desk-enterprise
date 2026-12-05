import {
  configurationInvalidationKey,
  configurationInvalidationNamespace,
  scheduleConfigurationInvalidation,
} from './configuration-invalidation';

/*
 * W3.69 (`BA-config-versioning-17`).
 *
 * The scheduler is the seam where "the apply committed" becomes "a notice is owed". Its
 * contract has three properties, and all three are asserted here rather than in the
 * integration spec, because they are about what this function does when the world is
 * incomplete - the integration spec proves the happy path against a real database.
 */

describe('scheduleConfigurationInvalidation (W3.69)', () => {
  it('schedules one notice on the standard namespace and key', async () => {
    const schedule = jest.fn(async () => ({ id: 'outbox-1', created: true }));

    const result = await scheduleConfigurationInvalidation({} as never, {
      cacheInvalidation: { schedule },
      revision: 4711,
      domains: ['settings'],
    });

    expect(result).toEqual({ scheduled: true });
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(
      {},
      { namespace: 'configuration.apply', key: 'applied', revision: 4711 },
    );
    expect(configurationInvalidationNamespace).toBe('configuration.apply');
    expect(configurationInvalidationKey).toBe('applied');
  });

  it('hands the database transaction to the outbox, never a fresh one', async () => {
    // The whole point: if the enqueue ran outside the apply transaction, a rollback of
    // the apply would leave a notice about a configuration nobody has, and a crash
    // after commit would lose the notice about one everybody has.
    const transaction = { marker: 'apply-transaction' };
    const schedule = jest.fn(
      async (_transaction: unknown) => ({ id: 'outbox-1', created: true }),
    );

    await scheduleConfigurationInvalidation(transaction as never, {
      cacheInvalidation: { schedule },
      revision: 1,
      domains: ['routing'],
    });

    expect(schedule.mock.calls[0]?.[0]).toBe(transaction);
  });

  it('reports "not scheduled" instead of failing when nobody owns delivery', async () => {
    // The CLI, scripts and specs build the writers without a Nest container. A missing
    // owner means the caches expire on their TTL; it must never turn a committed
    // configuration into a failed activation.
    await expect(
      scheduleConfigurationInvalidation({} as never, {
        revision: 1,
        domains: ['settings'],
      }),
    ).resolves.toEqual({ scheduled: false });
  });

  it('propagates a failure so the apply transaction rolls back with it', async () => {
    // A notice that could not be written is a notice owed by a configuration that must
    // not become active: catching it here would commit the change and hide the debt.
    const schedule = jest.fn(async () => {
      throw new Error('CACHE_INVALIDATION_OUTBOX_WRITE_FAILED');
    });

    await expect(
      scheduleConfigurationInvalidation({} as never, {
        cacheInvalidation: { schedule },
        revision: 9,
        domains: ['settings'],
      }),
    ).rejects.toThrow('CACHE_INVALIDATION_OUTBOX_WRITE_FAILED');
  });
});
