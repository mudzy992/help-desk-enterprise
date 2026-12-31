import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { RecentRequestLogEntry } from './recent-request-log.types';
import { RecentRequestLogStore } from './recent-request-log.store';

function entry(
  message: string,
  timestamp = '2026-12-20T12:00:00.000Z',
): RecentRequestLogEntry {
  return {
    timestamp,
    level: 'warn',
    context: 'Bootstrap',
    message,
    requestId: 'request-123',
  };
}

describe('RecentRequestLogStore (W1.20, BA-xcut-28)', () => {
  const createMany = jest.fn();
  const findMany = jest.fn();
  const deleteMany = jest.fn();
  const executeRaw = jest.fn();
  let store: RecentRequestLogStore;

  beforeEach(() => {
    jest.clearAllMocks();
    createMany.mockResolvedValue({ count: 0 });
    findMany.mockResolvedValue([]);
    deleteMany.mockResolvedValue({ count: 0 });
    executeRaw.mockResolvedValue(0);
    const prisma = {
      recentRequestLog: { createMany, findMany, deleteMany },
      $executeRaw: executeRaw,
    } as unknown as PrismaService;
    store = new RecentRequestLogStore(prisma);
  });

  it('persists structured sanitized entries and returns them from shared storage', async () => {
    const persisted = {
      id: randomUUID(),
      createdAt: new Date('2026-12-20T12:00:00.000Z'),
      level: 'warn',
      context: 'Bootstrap',
      message: 'service ready',
      requestId: 'request-123',
    };
    findMany.mockResolvedValue([persisted]);

    store.append(entry('service ready'));
    await store.flush();
    const since = new Date('2026-12-20T11:00:00.000Z');
    await expect(store.listSince(since)).resolves.toEqual([
      {
        timestamp: '2026-12-20T12:00:00.000Z',
        level: 'warn',
        context: 'Bootstrap',
        message: 'service ready',
        requestId: 'request-123',
      },
    ]);

    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          level: 'warn',
          context: 'Bootstrap',
          message: 'service ready',
          requestId: 'request-123',
          createdAt: new Date('2026-12-20T12:00:00.000Z'),
        }),
      ],
    });
    expect(findMany).toHaveBeenCalledWith({
      where: { createdAt: { gte: since } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50_000,
    });
  });

  it('returns the newest capped rows in chronological order', async () => {
    const recent = {
      id: randomUUID(),
      createdAt: new Date('2026-12-20T12:02:00.000Z'),
      level: 'log',
      context: 'RequestMetrics',
      message: 'recent request',
      requestId: 'request-latest',
    };
    const older = {
      ...recent,
      id: randomUUID(),
      createdAt: new Date('2026-12-20T12:01:00.000Z'),
      message: 'older request',
      requestId: 'request-older',
    };
    findMany.mockResolvedValue([recent, older]);

    await expect(store.listSince(new Date('2026-12-20T12:00:00.000Z'))).resolves.toEqual([
      expect.objectContaining({ requestId: 'request-older' }),
      expect.objectContaining({ requestId: 'request-latest' }),
    ]);
  });

  it('streams a large recent-log window through fixed-size keyset pages', async () => {
    const rows = Array.from({ length: 600 }, (_, index) => ({
      id: `log-${String(index).padStart(4, '0')}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      level: 'warn',
      context: 'RequestMetrics',
      message: `synthetic log ${index}`,
      requestId: `request-${index}`,
    }));
    const pageSizes: number[] = [];
    let queryCount = 0;
    const streamedFindMany = jest.fn(async (query: {
      readonly skip?: number;
      readonly take: number;
      readonly where?: { readonly AND?: readonly unknown[] };
    }) => {
      queryCount += 1;
      if (query.skip !== undefined) {
        expect(query.skip).toBe(49_999);
        return [];
      }
      pageSizes.push(query.take);
      expect(query.where?.AND).toEqual(expect.arrayContaining([expect.any(Object)]));
      const offset = (queryCount - 2) * 256;
      return rows.slice(offset, offset + query.take);
    });
    const transaction = {
      recentRequestLog: { findMany: streamedFindMany },
    };

    const exported = [];
    for await (const item of store.streamSince(
      new Date('2025-12-31T00:00:00.000Z'),
      transaction as never,
    )) {
      exported.push(item);
    }

    expect(exported).toHaveLength(rows.length);
    expect(exported[0]?.requestId).toBe(rows[0]?.requestId);
    expect(exported.at(-1)?.requestId).toBe(rows.at(-1)?.requestId);
    expect(pageSizes).toEqual([256, 256, 256, 256]);
    expect(queryCount).toBe(5);
  });

  it('cancels a recent-log page read before querying after disconnect', async () => {
    const controller = new AbortController();
    controller.abort(new Error('request disconnected'));
    const streamedFindMany = jest.fn();
    const stream = store.streamSince(
      new Date('2025-12-31T00:00:00.000Z'),
      { recentRequestLog: { findMany: streamedFindMany } } as never,
      controller.signal,
    );

    await expect(stream.next()).rejects.toThrow('request disconnected');
    expect(streamedFindMany).not.toHaveBeenCalled();
  });

  it('retries a failed database batch without losing queued entries', async () => {
    createMany.mockRejectedValueOnce(new Error('database unavailable'));
    store.append(entry('survives retry'));

    await store.flush();
    expect(store.pendingCount).toBe(1);

    createMany.mockResolvedValueOnce({ count: 1 });
    await store.flush();
    expect(store.pendingCount).toBe(0);
    expect(createMany).toHaveBeenCalledTimes(2);
    expect(createMany.mock.calls[0]?.[0].data[0].id).toBe(
      createMany.mock.calls[1]?.[0].data[0].id,
    );
  });

  it('bounds each write batch and applies configured retention cleanup', async () => {
    store.setRetentionDays(3);
    store.append(entry('bounded'));
    await store.flush();

    expect(deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: expect.any(Date) } },
    });
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('rejects a persisted-log retention period above the 30-day maximum', () => {
    expect(() => store.setRetentionDays(31)).toThrow(
      'request log retention must be an integer between 1 and 30 days',
    );
    expect(() => store.setRetentionDays(Number.MAX_SAFE_INTEGER)).toThrow(
      'request log retention must be an integer between 1 and 30 days',
    );
  });

  it('applies a valid retention setting and prunes immediately without an export', async () => {
    const now = Date.parse('2026-12-31T12:00:00.000Z');
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await store.applyRetentionDays(30);
    } finally {
      dateNow.mockRestore();
    }

    const deleteQuery = deleteMany.mock.calls[0]?.[0];
    expect(deleteQuery?.where.createdAt.lt.getTime()).toBe(
      now - 30 * 24 * 60 * 60 * 1_000,
    );
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });
});
