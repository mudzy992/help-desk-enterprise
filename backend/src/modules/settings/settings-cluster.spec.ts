import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { applicationSettings } from './definitions/application-settings';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { workerHeartbeatStaleSecondsRedisKey } from './worker-heartbeat-staleness';
import { SettingsRealtimeHub } from './settings-realtime.hub';
import {
  parseSettingsRealtimeMessage,
  readSettingsRealtimeMetrics,
  resetSettingsRealtimeMetricsForTests,
  settingsRealtimeInstanceId,
  type SettingsRealtimeMessage,
} from './settings-realtime.bridge';
import {
  resetSettingsSnapshots,
  setSharedSettingsSnapshotTtlMs,
} from './settings-snapshot';
import { SettingsService } from './settings.service';
import { resetCriticalSnapshots } from './settings-critical-snapshot';
import type { PrismaService } from '../../common/prisma/prisma.service';

/*
  W3.25 (`BA-settings-02`), acceptance as a test: two API instances, one
  database, warmed caches.

  The two services share the rows (one in-memory database) but each gets its own
  Prisma *object*, because that identity is what keys the process-local settings
  listing - exactly like two processes that cannot see each other's WeakMap.
*/

const registry = createSettingsRegistry(applicationSettings);
const mutation = { reason: 'cluster proof', actorUserId: 'admin-1' };

function instanceB(memory: ReturnType<typeof createInMemorySettingsPrisma>): PrismaService {
  // Same delegates (same database), different object identity (different process cache).
  return {
    appSetting: memory.prisma.appSetting,
    changeLog: memory.prisma.changeLog,
    configRevision: memory.prisma.configRevision,
    $transaction: memory.prisma.$transaction,
  } as unknown as PrismaService;
}

function fakePublisher() {
  const published: SettingsRealtimeMessage[] = [];
  return {
    published,
    publisher: {
      status: 'ready',
      publish: async (_channel: string, message: string) => {
        const parsed = parseSettingsRealtimeMessage(message);
        if (parsed !== null) published.push(parsed);
        return 1;
      },
    },
  };
}

describe('settings across two instances (W3.25, BA-settings-02)', () => {
  beforeEach(() => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    resetSettingsRealtimeMetricsForTests();
    setSharedSettingsSnapshotTtlMs(60_000);
  });

  afterEach(() => setSharedSettingsSnapshotTtlMs(5_000));

  it('instance B serves a value written by A once the bridge message is applied', async () => {
    const memory = createInMemorySettingsPrisma();
    const { published, publisher } = fakePublisher();
    const instanceA = new SettingsService(registry, memory.prisma as unknown as PrismaService, undefined, publisher as never);
    const hubB = new SettingsRealtimeHub();
    const instanceBService = new SettingsService(registry, instanceB(memory), hubB);

    // B's cache is warm with the old branding (the shared listing lives for a minute).
    const before = await runWithRequestId('b-1', () =>
      instanceBService.getSetting(settingKeys.publicBrandingAppName),
    );
    expect(before).toBe('Service Desk');

    await instanceA.setSettingValue(settingKeys.publicBrandingAppName, 'Novi naziv', mutation);

    // Nothing applied on B yet: this is the staleness the audit describes.
    expect(
      await runWithRequestId('b-2', () =>
        instanceBService.getSetting(settingKeys.publicBrandingAppName),
      ),
    ).toBe('Service Desk');

    // The bridge delivers A's message to B; the subscriber drops B's listing and
    // republishes to B's local sockets.
    const message = published[0];
    expect(message).toBeDefined();
    expect(message!.originId).toBe(settingsRealtimeInstanceId);
    expect(message!.entries.map((entry) => entry.key)).toEqual([
      settingKeys.publicBrandingAppName,
    ]);
    const socketEvents: string[] = [];
    hubB.subscribe((payload) => socketEvents.push(payload.key));
    // What the subscriber does on receipt (invalidation happens inside it too).
    const { invalidateSharedSettingsSnapshot } = await import('./settings-snapshot');
    invalidateSharedSettingsSnapshot();
    for (const entry of message!.entries) hubB.publish(entry);

    expect(socketEvents).toEqual([settingKeys.publicBrandingAppName]);
    expect(
      await runWithRequestId('b-3', () =>
        instanceBService.getSetting(settingKeys.publicBrandingAppName),
      ),
    ).toBe('Novi naziv');
  });

  it('a security-critical value is fresh on B on its next request, with no bridge at all', async () => {
    const memory = createInMemorySettingsPrisma();
    // No publisher: the fast path is down, which is the case the audit cares about.
    const instanceA = new SettingsService(registry, memory.prisma as unknown as PrismaService);
    const instanceBService = new SettingsService(registry, instanceB(memory));

    // The registry default is "on"; A switches the mode off, which is the
    // change that must not wait for a TTL on another instance.
    expect(
      await runWithRequestId('b-1', () =>
        instanceBService.getSetting(settingKeys.privateReadOnlyModeEnabled),
      ),
    ).toBe(true);

    await instanceA.setSettingValue(settingKeys.privateReadOnlyModeEnabled, false, mutation);

    // Same cached listing on B, no message delivered, first request after the
    // change: still the new policy, because this key is read fresh every request.
    expect(
      await runWithRequestId('b-2', () =>
        instanceBService.getSetting(settingKeys.privateReadOnlyModeEnabled),
      ),
    ).toBe(false);
  });

  it('numbers the change: one revision per batch, and it moves with the commit', async () => {
    const memory = createInMemorySettingsPrisma();
    const { published, publisher } = fakePublisher();
    const service = new SettingsService(
      registry,
      memory.prisma as unknown as PrismaService,
      undefined,
      publisher as never,
    );

    const single = await service.setSettingValue(
      settingKeys.publicBrandingAppName,
      'Prvi',
      mutation,
    );
    const batch = await service.setSettingValues(
      [
        { key: settingKeys.publicMaintenanceEnabled, value: true },
        { key: settingKeys.publicBrandingAppName, value: 'Drugi' },
      ],
      mutation,
    );

    expect(batch.revision).toBe(single.revision + 1n);
    expect(published.map((message) => message.revision)).toEqual([
      Number(single.revision),
      Number(batch.revision),
    ]);
    // Two entries in one message: the batch is one change, not two.
    expect(published[1]?.entries).toHaveLength(2);
    expect(memory.getRevision('settings')).toBe(batch.revision);
  });

  it('saves even when the broker is down, and says so in the counters', async () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(
      registry,
      memory.prisma as unknown as PrismaService,
      undefined,
      { status: 'reconnecting', publish: jest.fn() } as never,
    );

    await expect(
      service.setSettingValue(settingKeys.publicBrandingAppName, 'Bez brokera', mutation),
    ).resolves.toMatchObject({ revision: expect.any(BigInt) });
    expect(readSettingsRealtimeMetrics().publishSkipped).toBe(1);
    expect(
      await runWithRequestId('after', () =>
        service.getSetting(settingKeys.publicBrandingAppName),
      ),
    ).toBe('Bez brokera');
  });

  it('mirrors a committed worker threshold to Redis without broadcasting its private value', async () => {
    const memory = createInMemorySettingsPrisma();
    const redis = {
      status: 'ready',
      set: jest.fn().mockResolvedValue('OK'),
      publish: jest.fn().mockResolvedValue(0),
    };
    const service = new SettingsService(
      registry,
      memory.prisma as unknown as PrismaService,
      undefined,
      redis as never,
    );

    await service.setSettingValue(
      settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
      300,
      mutation,
    );

    expect(redis.set).toHaveBeenCalledWith(
      workerHeartbeatStaleSecondsRedisKey,
      '300',
    );
    expect(redis.publish).not.toHaveBeenCalled();
    await expect(
      runWithRequestId('threshold-after-write', () =>
        service.getSetting(
          settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
        ),
      ),
    ).resolves.toBe(300);
  });

  it('keeps the PostgreSQL-backed setting successful when Redis mirror writes fail', async () => {
    const memory = createInMemorySettingsPrisma();
    const redis = {
      status: 'ready',
      set: jest.fn().mockRejectedValue(new Error('Redis unavailable')),
      publish: jest.fn().mockResolvedValue(0),
    };
    const service = new SettingsService(
      registry,
      memory.prisma as unknown as PrismaService,
      undefined,
      redis as never,
    );

    await expect(
      service.setSettingValue(
        settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
        450,
        mutation,
      ),
    ).resolves.toMatchObject({
      updatedKeys: [
        settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
      ],
    });
    expect(redis.set).toHaveBeenCalledWith(
      workerHeartbeatStaleSecondsRedisKey,
      '450',
    );
    await expect(
      runWithRequestId('threshold-after-redis-failure', () =>
        service.getSetting(
          settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
        ),
      ),
    ).resolves.toBe(450);
  });
});
