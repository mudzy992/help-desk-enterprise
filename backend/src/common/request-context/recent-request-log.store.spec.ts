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
});
