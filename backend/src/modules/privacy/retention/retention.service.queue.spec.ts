import { RetentionService } from './retention.service';
import type { PrivacyConfiguration } from '../privacy-configuration.loader';

/*
  W3.52 (`BA-privacy-09`) at the service boundary: what `runCategory` does with a
  `QUEUED` row a request already committed.

  The finding is about the request→queue boundary: a job that is delivered twice
  must not run twice, a job that is delivered after the run was cancelled must do
  nothing, and a request the gate refuses must still leave its row behind.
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

class FakeRedis {
  readonly values = new Map<string, { token: string; expiresAt: number }>();

  async set(key: string, value: string, _mode: 'PX', ttlMs: number, _condition: 'NX') {
    this.values.set(key, { token: value, expiresAt: Date.now() + ttlMs });
    return 'OK' as const;
  }

  async eval(_script: string, _numberOfKeys: number, key: string, ...args: (string | number)[]) {
    const entry = this.values.get(key);
    if (entry === undefined || entry.expiresAt <= Date.now() || entry.token !== args[0]) return 0;
    if (args[1] !== undefined) {
      entry.expiresAt = Date.now() + Number(args[1]);
      return 1;
    }
    this.values.delete(key);
    return 1;
  }
}

const configuration: PrivacyConfiguration = {
  enabled: true,
  runAtLocalTime: '02:30',
  maxMinutesPerNight: 240,
  timeZone: 'Europe/Sarajevo',
  retentionDays: { sessions: 90, attachments: 90 },
} as unknown as PrivacyConfiguration;

const now = new Date('2026-12-02T02:30:00Z');

function buildHarness(seed: Partial<RunRow> & { id: string }) {
  const rows: RunRow[] = [
    {
      category: 'sessions',
      mode: 'DRY_RUN',
      status: 'QUEUED',
      configDays: 90,
      itemCount: 0,
      bytesFreed: 0n,
      oldestAt: null,
      newestAt: null,
      refs: [],
      refsTruncated: false,
      error: null,
      triggeredByUserId: 'dpo-1',
      startedAt: now,
      finishedAt: null,
      leaseToken: null,
      ...seed,
    },
  ];
  const writes: { where: Record<string, unknown>; data: Record<string, unknown> }[] = [];
  let created = 0;
  let previews = 0;

  const prisma = {
    retentionRun: {
      create: async ({ data }: { data: Partial<RunRow> }) => {
        created += 1;
        const row: RunRow = {
          id: `created-${created}`,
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
          startedAt: now,
          finishedAt: null,
          leaseToken: null,
        };
        rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        writes.push({ where, data });
        if (where.status === 'RUNNING' && where.category !== undefined) {
          // failAbandonedRuns: nothing to abandon in these tests.
          return { count: 0 };
        }
        const target = rows.find(
          (row) =>
            (where.id === undefined || row.id === where.id) &&
            (where.status === undefined || row.status === where.status) &&
            (where.category === undefined || row.category === where.category) &&
            (where.mode === undefined || row.mode === where.mode) &&
            (where.leaseToken === undefined || row.leaseToken === where.leaseToken) &&
            (where.startedAt === undefined || row.startedAt < (where.startedAt as { lt: Date }).lt),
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
      preview: async () => {
        previews += 1;
        return { count: 3, bytes: 0n, oldestAt: null, newestAt: null };
      },
      executeBatch: async () => {
        previews += 1;
        return { items: 1, bytes: 0n, failures: 0, refs: [], oldestAt: null, newestAt: null, done: true };
      },
    },
  };

  const service = new RetentionService(
    prisma as never,
    { load: async () => configuration } as never,
    {} as never,
    new FakeRedis() as never,
  );
  return { service, rows, writes, created: () => created, previews: () => previews };
}

describe('RetentionService with a queued request (W3.52)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(now);
  });

  afterEach(() => jest.useRealTimers());

  it('claims the committed QUEUED row instead of inventing a second one', async () => {
    const harness = buildHarness({ id: 'run-queued' });
    const view = await harness.service.runCategory({
      category: 'sessions',
      mode: 'DRY_RUN',
      triggeredByUserId: null,
      deadline: new Date(now.getTime() + 60 * 60_000),
      configuration,
      now,
      runId: 'run-queued',
    });

    expect(view.id).toBe('run-queued');
    expect(view.status).toBe('COMPLETED');
    expect(harness.created()).toBe(0);
    expect(harness.writes.find((write) => write.where.id === 'run-queued')).toMatchObject({
      where: { id: 'run-queued', status: 'QUEUED' },
      data: { status: 'RUNNING' },
    });
  });

  it('runs a redelivered job once: the second delivery finds nothing to claim', async () => {
    const harness = buildHarness({ id: 'run-queued' });
    const input = {
      category: 'sessions' as const,
      mode: 'DRY_RUN' as const,
      triggeredByUserId: null,
      deadline: new Date(now.getTime() + 60 * 60_000),
      configuration,
      now,
      runId: 'run-queued',
    };
    const first = await harness.service.runCategory(input);
    const second = await harness.service.runCategory(input);

    expect(first.status).toBe('COMPLETED');
    // The second call reports the run as it stands and does not touch the data again.
    expect(second.id).toBe('run-queued');
    expect(second.status).toBe('COMPLETED');
    expect(harness.previews()).toBe(1);
    expect(harness.created()).toBe(0);
  });

  it('fails the queued row when the gate refuses the execution', async () => {
    const harness = buildHarness({ id: 'run-exec', mode: 'EXECUTE', category: 'attachments' });
    const view = await harness.service.runCategory({
      category: 'attachments',
      mode: 'EXECUTE',
      triggeredByUserId: 'dpo-1',
      deadline: new Date(now.getTime() + 60 * 60_000),
      configuration,
      now,
      runId: 'run-exec',
    });

    expect(view.status).toBe('SKIPPED');
    expect(view.id).toBe('run-exec');
    expect(harness.created()).toBe(0);
    expect(harness.writes.some((write) => write.where.id === 'run-exec' && write.data.status === 'SKIPPED')).toBe(true);
  });

  it('turns a queued request nobody delivered into a visible failure', async () => {
    const harness = buildHarness({ id: 'run-old', startedAt: new Date(now.getTime() - 2 * 60 * 60_000) });
    const failed = await harness.service.failStaleQueued(now);
    expect(failed).toBe(1);
    expect(harness.rows[0]).toMatchObject({ status: 'FAILED', error: 'intent_not_delivered' });
  });

  it('leaves a fresh queued request alone', async () => {
    const harness = buildHarness({ id: 'run-fresh' });
    expect(await harness.service.failStaleQueued(now)).toBe(0);
    expect(harness.rows[0]?.status).toBe('QUEUED');
  });
});
