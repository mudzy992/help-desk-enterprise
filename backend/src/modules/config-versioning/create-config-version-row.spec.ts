import {
  createConfigVersion,
  createConfigVersionRow,
  configVersionNumberLockKey,
  isVersionNumberConflict,
} from './create-config-version-row';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { computeConfigSnapshotIntegrity } from './config-snapshot-integrity';
import { configSnapshotLimits, configVersioningErrorCodes } from './config-versioning.constants';

/*
 * W3.32 (`BA-config-versioning-08`): the version number was `SELECT max + 1` and
 * then an insert, so two creators read the same maximum. The column is `@unique`,
 * so the loser got a raw `P2002` and the endpoint answered 500.
 *
 * Two guarantees now: the number is chosen under a transaction-scoped lock with the
 * insert in the same transaction, and the wrapper retries the one case the lock
 * cannot cover (a writer that does not take it).
 */
const snapshot = createConfigSnapshotFixture();

function transactionDouble(latestVersion: number | null) {
  const calls: string[] = [];
  const transaction = {
    $queryRaw: jest.fn(async (_strings: TemplateStringsArray) => {
      calls.push('lock');
      return [{ lock: '' }];
    }),
    configVersion: {
      findFirst: jest.fn(async () => {
        calls.push('max');
        return latestVersion === null ? null : { version: latestVersion };
      }),
      create: jest.fn(
        async (args: {
          data: {
            version: number;
            status: string;
            snapshotHash?: string;
            snapshotBytes?: number;
          };
        }) => {
          calls.push('insert');
          return { id: `version-${args.data.version}`, version: args.data.version };
        },
      ),
    },
  };
  return { transaction, calls };
}

describe('snapshot fingerprint on write (W3.67)', () => {
  it('stores the hash and the size in the same insert as the snapshot', async () => {
    const { transaction } = transactionDouble(1);
    const integrity = computeConfigSnapshotIntegrity(snapshot);

    await createConfigVersionRow(transaction as never, {
      snapshot,
      releaseNotes: 'captured',
      createdByUserId: 'user-1',
    });

    const data = transaction.configVersion.create.mock.calls[0]![0].data;
    expect(data.snapshotHash).toBe(integrity.hash);
    expect(data.snapshotBytes).toBe(integrity.bytes);
    // One statement: a row can never exist with a snapshot and no fingerprint.
    expect(transaction.configVersion.create).toHaveBeenCalledTimes(1);
  });

  it('refuses an oversized snapshot before the row is inserted', async () => {
    const { transaction } = transactionDouble(null);
    const oversized = { ...snapshot, settings: { 'public.big.blob': 'x'.repeat(configSnapshotLimits.maxBytes) } };

    await expect(
      createConfigVersionRow(transaction as never, {
        snapshot: oversized as never,
        releaseNotes: null,
        createdByUserId: null,
      }),
    ).rejects.toMatchObject({ code: configVersioningErrorCodes.snapshotTooLarge });
    expect(transaction.configVersion.create).not.toHaveBeenCalled();
  });
});

describe('createConfigVersionRow', () => {
  it('takes the version-number lock before reading the maximum, and inserts in between', async () => {
    const { transaction, calls } = transactionDouble(7);

    const created = await createConfigVersionRow(transaction as never, {
      snapshot,
      releaseNotes: null,
      createdByUserId: 'user-1',
    });

    expect(created).toEqual({ id: 'version-8', version: 8 });
    // Order is the guarantee: max computed under the lock, insert before release.
    expect(calls).toEqual(['lock', 'max', 'insert']);
    expect(transaction.$queryRaw).toHaveBeenCalledTimes(1);
    const statement = transaction.$queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    // The key is interpolated as a parameter, so it lives in the values; the
    // skeleton carries the lock function and the `::text` cast Prisma needs.
    expect(String(statement[0])).toContain('pg_advisory_xact_lock');
    expect(String(statement[0])).toContain('::text');
    expect(statement.slice(1)).toContain(configVersionNumberLockKey);
  });

  it('starts at 1 on an empty table and keeps the requested status', async () => {
    const { transaction } = transactionDouble(null);

    const created = await createConfigVersionRow(transaction as never, {
      snapshot,
      releaseNotes: 'Rollback',
      createdByUserId: 'user-1',
      status: 'VALIDATED',
    });

    expect(created.version).toBe(1);
    expect(transaction.configVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'VALIDATED' }) }),
    );
  });
});

describe('createConfigVersion', () => {
  it('retries a lost race instead of surfacing P2002 as a 500', async () => {
    const conflict = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target: ['version'] },
    });
    const $transaction = jest
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ id: 'version-9', version: 9 });

    await expect(
      createConfigVersion({ $transaction } as never, {
        snapshot,
        releaseNotes: null,
        createdByUserId: 'user-1',
      }),
    ).resolves.toEqual({ id: 'version-9', version: 9 });
    expect($transaction).toHaveBeenCalledTimes(2);
  });

  it('stops after three collisions and says why', async () => {
    const conflict = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target: ['version'] },
    });
    const $transaction = jest.fn().mockRejectedValue(conflict);

    await expect(
      createConfigVersion({ $transaction } as never, {
        snapshot,
        releaseNotes: null,
        createdByUserId: null,
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG_STALE',
      context: { reason: 'version-number-conflict', attempts: 3 },
    });
    expect($transaction).toHaveBeenCalledTimes(3);
  });

  /*
    W3.92 (`BA-config-versioning-19`): creation must not be able to leave a version
    behind without its author. The step that writes the audit entry therefore runs
    inside the creating transaction, after the insert — if it fails, the version does
    not exist either.
  */
  it('runs the in-transaction step after the insert, inside the same transaction', async () => {
    const { transaction, calls } = transactionDouble(2);
    const hook = jest.fn(
      async (_tx: unknown, created: { readonly id: string; readonly version: number }) => {
        calls.push(`hook:${created.id}`);
      },
    );

    const created = await createConfigVersionRow(transaction as never, {
      snapshot,
      releaseNotes: 'captured',
      createdByUserId: 'user-1',
      withinTransaction: hook,
    });

    expect(calls).toEqual(['lock', 'max', 'insert', `hook:${created.id}`]);
    expect(hook).toHaveBeenCalledWith(transaction, { id: 'version-3', version: 3 });
  });

  it('fails the whole creation when the in-transaction step fails', async () => {
    const { transaction } = transactionDouble(2);

    await expect(
      createConfigVersionRow(transaction as never, {
        snapshot,
        releaseNotes: 'captured',
        createdByUserId: 'user-1',
        withinTransaction: async () => {
          throw new Error('audit unavailable');
        },
      }),
    ).rejects.toThrow('audit unavailable');
  });

  it('recognises only a version collision', () => {
    expect(
      isVersionNumberConflict({ code: 'P2002', meta: { target: ['version'] } }),
    ).toBe(true);
    // Another unique column is a different problem and must not be retried blindly.
    expect(
      isVersionNumberConflict({ code: 'P2002', meta: { target: ['status'] } }),
    ).toBe(false);
    expect(isVersionNumberConflict({ code: 'P2003' })).toBe(false);
    expect(isVersionNumberConflict(null)).toBe(false);
  });
});
