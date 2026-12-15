import { WebsocketMetricsService } from './websocket-metrics.service';
import { websocketEmitRoomKinds } from '../websocket/websocket-emit-counter';
import { opsRedisKeys, websocketCounterTtlSeconds } from './ops-state.store';

describe('WebsocketMetricsService', () => {
  it('writes finite room counters and one shared per-minute heartbeat key', async () => {
    const commands: Array<[string, ...unknown[]]> = [];
    const pipeline = {
      incrby: (...args: unknown[]) => (commands.push(['incrby', ...args]), pipeline),
      expire: (...args: unknown[]) => (commands.push(['expire', ...args]), pipeline),
      set: (...args: unknown[]) => (commands.push(['set', ...args]), pipeline),
      exec: jest.fn(async () => []),
    };
    const service = new WebsocketMetricsService({
      getClient: () => ({ pipeline: () => pipeline }),
    } as never);
    const nowMs = 31_000_000 * 60_000 + 5_000;
    const minute = Math.floor(nowMs / 60_000);
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    (service as unknown as { pending: Map<string, number> }).pending.set('staff', 4);

    try {
      await service.flush();
    } finally {
      jest.restoreAllMocks();
    }

    expect(commands).toContainEqual(['incrby', opsRedisKeys.websocketEmit('staff', minute), 4]);
    expect(commands).toContainEqual([
      'set',
      opsRedisKeys.websocketHeartbeat(minute),
      String(minute),
      'EX',
      websocketCounterTtlSeconds,
    ]);
    expect(commands.filter(([command]) => command === 'set')).toHaveLength(1);
    expect(opsRedisKeys.websocketHeartbeat(minute)).toBe(`ops:ws:hb:${minute}`);
    expect(websocketEmitRoomKinds).toHaveLength(6);
  });

  it('records quiet-minute liveness without emitting a false shutdown heartbeat', async () => {
    const commands: Array<[string, ...unknown[]]> = [];
    const pipeline = {
      incrby: (...args: unknown[]) => (commands.push(['incrby', ...args]), pipeline),
      expire: (...args: unknown[]) => (commands.push(['expire', ...args]), pipeline),
      set: (...args: unknown[]) => (commands.push(['set', ...args]), pipeline),
      exec: jest.fn(async () => []),
    };
    const service = new WebsocketMetricsService({
      getClient: () => ({ pipeline: () => pipeline }),
    } as never);
    const nowMs = 31_000_001 * 60_000 + 5_000;
    const minute = Math.floor(nowMs / 60_000);
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    try {
      await service.flush();
      await service.flush(false);
    } finally {
      jest.restoreAllMocks();
    }

    expect(commands).toEqual([[
      'set',
      opsRedisKeys.websocketHeartbeat(minute),
      String(minute),
      'EX',
      websocketCounterTtlSeconds,
    ]]);
  });
});
