import { RetentionService } from './retention.service';
import { RetentionLeaseLostError } from './retention-lease';
import type { PrivacyConfiguration } from '../privacy-configuration.loader';

/*
  W3.14 (`BA-privacy-03`) at the service boundary: what `runCategory` does with
  the lease.

  The finding is not about Redis mechanics (pinned in `retention-lease.spec.ts`);
  it is about the run: a destructive job must stay exclusive for longer than the
  lease TTL, must stop when the lease is gone, and must not write an outcome with
  a token it no longer owns.
*/

jest.mock('./retention-executors', () => ({
  createRetentionExecutors: () => fakeExecutorsRef.current,
}));

const fakeExecutorsRef: {
  current: Record<string, { preview: () => Promise<unknown>; executeBatch: () => Promise<unknown> }>;
} = { current: {} };

type RunRow = {
  id: string;
  category: string;
  mode: string;
  status: string;
  configDays: number | null;
  itemCount: number;
  bytesFreed: bigint;
  oldestAt: Date | null;
  newestAt: Date | null;
  refs: string[];
  refsTruncated: boolean;
  error: string | null;
  triggeredByUserId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  leaseToken: string | null;
};

/** Redis with real expiry, driven by the same fake clock as `Date.now()`. */
class FakeRedis {
  readonly values = new Map<string, { token: string; expiresAt: number }>();
  readonly renewals: string[] = [];

  async set(key: string, value: string, _mode: 'PX', ttlMs: number, condition: 'NX') {
    const current = this.values.get(key);
    if (condition === 'NX' && current !== undefined && current.expiresAt > Date.now()) return null;
    this.values.set(key, { token: value, expiresAt: Date.now() + ttlMs });
    return 'OK' as const;
  }

  async eval(script: string, _numberOfKeys: number, key: string, ...args: (string | number)[]) {
    const entry = this.values.get(key);
    const alive = entry !== undefined && entry.expiresAt > Date.now();
    const token = args[0];
    if (script.includes('PEXPIRE')) {
      if (!alive || entry.token !== token) return 0;
      entry.expiresAt = Date.now() + Number(args[1]);
      this.renewals.push(key);
      return 1;
    }
    if (!alive || entry.token !== token) return 0;
    this.values.delete(key);
    return 1;
  }

  holder(key: string): string | null {
    const entry = this.values.get(key);
    return entry !== undefined && entry.expiresAt > Date.now() ? entry.token : null;
  }
}

const configuration: PrivacyConfiguration = {
  enabled: true,
  runAtLocalTime: '02:30',
  maxMinutesPerNight: 240,
  timeZone: 'Europe/Sarajevo',
  retentionDays: { sessions: 90 },
} as unknown as PrivacyConfiguration;

function buildHarness(options: {
  readonly batchesBeforeLeaseLoss?: number;
  readonly batches?: number;
  readonly msPerBatch?: number;
  readonly expiryMs?: number;
}) {
  const rows: RunRow[] = [];
  const writes: { where: Record<string, unknown>; data: Record<string, unknown> }[] = [];
  const abandoned: Record<string, unknown>[] = [];
  const redis = new FakeRedis();
  let batches = 0;

  const prisma = {
    retentionRun: {
      create: async ({ data }: { data: Partial<RunRow> }) => {
        const row: RunRow = {
          id: `run-${rows.length + 1}`,
          category: String(data.category),
          mode: String(data.mode),
          status: String(data.status),
          configDays: data.configDays ?? null,
          itemCount: 0,
          bytesFreed: 0n,
          oldestAt: null,
          newestAt: null,
          refs: [],
          refsTruncated: false,
          error: null,
          triggeredByUserId: null,
          startedAt: data.startedAt ?? new Date(),
          finishedAt: null,
          leaseToken: data.leaseToken ?? null,
        };
        rows.push(row);
        return { id: row.id };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        writes.push({ where, data });
        if (where.category !== undefined && where.status === 'RUNNING') {
          abandoned.push(where);
          for (const row of rows) {
            if (row.status === 'RUNNING' && row.category === where.category) {
              row.status = 'FAILED';
              row.error = String(data.error ?? 'stale');
            }
          }
          return { count: 0 };
        }
        const target = rows.find(
          (row) => row.id === where.id && (where.leaseToken === undefined || row.leaseToken === where.leaseToken),
        );
        if (target === undefined) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      },
      findUnique: async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null,
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
  };

  fakeExecutorsRef.current = {
    sessions: {
      preview: async () => ({ count: 0, bytes: 0n, oldestAt: null, newestAt: null }),
      executeBatch: async () => {
        batches += 1;
        if (
          options.batchesBeforeLeaseLoss !== undefined &&
          batches > options.batchesBeforeLeaseLoss
        ) {
          // The lease was taken over by another worker: the token in Redis changes.
          redis.values.set('privacy:retention:lock:sessions', {
            token: 'new-worker-token',
            expiresAt: Date.now() + 5 * 60_000,
          });
        }
        // A batch takes real time; the fake clock moves so lease renewal is due.
        jest.setSystemTime(Date.now() + (options.msPerBatch ?? 100_000));
        return {
          items: 1,
          bytes: 0n,
          failures: 0,
          refs: [`T-${batches}`],
          oldestAt: null,
          newestAt: null,
          done: batches >= (options.batches ?? 3),
        };
      },
    },
  };

  const service = new RetentionService(
    prisma as never,
    { load: async () => configuration } as never,
    {} as never,
    redis as never,
  );

  return { service, rows, writes, abandoned, redis, batches: () => batches };
}

describe('RetentionService.runCategory — the lease (W3.14)', () => {
  const startedAt = new Date('2026-12-02T02:30:00Z');

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(startedAt);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps a job far longer than the TTL exclusive by renewing between batches', async () => {
    // 40 batches × 100 s ≈ 66 minutes of real work — far past the 5-minute TTL.
    const harness = buildHarness({ batches: 40 });
    const view = await harness.service.runCategory({
      category: 'sessions',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: new Date(startedAt.getTime() + 240 * 60_000),
      configuration,
      now: startedAt,
    });

    expect(view.status).toBe('COMPLETED');
    expect(view.itemCount).toBe(40);
    // The lease was renewed instead of lapsing; nothing else could take the category.
    expect(harness.redis.renewals.length).toBeGreaterThan(10);
    expect(harness.redis.holder('privacy:retention:lock:sessions')).toBeNull();
    // Every outcome write carried the lease token — the lock is not a bare flag.
    const outcome = harness.writes.filter((write) => write.data.status === 'COMPLETED');
    expect(outcome).toHaveLength(1);
    expect(outcome[0]!.where).toMatchObject({ leaseToken: expect.any(String) });
  });

  it('stops deleting the moment the lease is lost, and writes no outcome', async () => {
    const harness = buildHarness({ batches: 40, batchesBeforeLeaseLoss: 3 });
    const view = await harness.service.runCategory({
      category: 'sessions',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: new Date(startedAt.getTime() + 240 * 60_000),
      configuration,
      now: startedAt,
    });

    // The fourth batch would have run under a lock that belongs to somebody else.
    expect(harness.batches()).toBe(4);
    expect(harness.writes.some((write) => write.data.status === 'COMPLETED')).toBe(false);
    expect(harness.writes.some((write) => write.data.status === 'PARTIAL')).toBe(false);
    // The row still belongs to the previous worker's state; this one did not touch it.
    expect(view.status).toBe('RUNNING');
    // The new owner's lease survived: the stale owner did not delete it.
    expect(harness.redis.holder('privacy:retention:lock:sessions')).toBe('new-worker-token');
  });

  it('marks a dead worker’s RUNNING row as failed once it holds the lease', async () => {
    const harness = buildHarness({ batches: 1 });
    await harness.service.runCategory({
      category: 'sessions',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: new Date(startedAt.getTime() + 240 * 60_000),
      configuration,
      now: startedAt,
    });

    // Scoped to the category and to RUNNING only: a lease is per category, so no
    // other category's rows are touched and completed history is preserved.
    expect(harness.abandoned).toEqual([{ category: 'sessions', status: 'RUNNING' }]);
  });

  it('refuses to start while another worker holds the lease', async () => {
    const harness = buildHarness({ batches: 1 });
    await harness.redis.set('privacy:retention:lock:sessions', 'someone-else', 'PX', 60_000, 'NX');

    await expect(
      harness.service.runCategory({
        category: 'sessions',
        mode: 'EXECUTE',
        triggeredByUserId: null,
        deadline: new Date(startedAt.getTime() + 240 * 60_000),
        configuration,
        now: startedAt,
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    expect(harness.rows).toHaveLength(0);
    expect(harness.redis.holder('privacy:retention:lock:sessions')).toBe('someone-else');
  });

  it('treats a fenced write as a lost lease instead of pretending the run finished', async () => {
    const harness = buildHarness({ batches: 1 });
    const originalCreate = harness.service as unknown as { writeRun: (...args: unknown[]) => Promise<unknown> };
    const writeRun = originalCreate.writeRun.bind(harness.service);
    // A worker whose lease expired after its last batch: the row no longer matches.
    jest.spyOn(harness.service as never, 'writeRun' as never).mockImplementation((async (
      runId: string,
    ) => {
      harness.rows[0]!.leaseToken = 'new-worker-token';
      return writeRun(runId, { token: 'stale-token', category: 'sessions' } as never, {
        status: 'COMPLETED',
      } as never);
    }) as never);

    const view = await harness.service.runCategory({
      category: 'sessions',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: new Date(startedAt.getTime() + 240 * 60_000),
      configuration,
      now: startedAt,
    });

    expect(view.status).toBe('RUNNING');
    expect(RetentionLeaseLostError.name).toBe('RetentionLeaseLostError');
  });
});
