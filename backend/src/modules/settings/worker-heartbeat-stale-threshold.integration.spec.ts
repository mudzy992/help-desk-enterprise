import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type Redis from 'ioredis';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { changeLogEntityTypes } from '../change-log/change-log.constants';
import { deleteChangeLogRows } from '../change-log/delete-change-log-rows';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsService } from './settings.service';
import { resetSettingsSnapshots } from './settings-snapshot';
import { WorkerHeartbeatStaleThresholdCacheService } from './worker-heartbeat-stale-threshold-cache.service';
import { workerHeartbeatStaleSecondsRedisKey } from './worker-heartbeat-staleness';

/*
  W9.4 (BA-health-04): prove the PostgreSQL setting remains authoritative and
  its best-effort Redis projection is readable through the configured client
  namespace. Unit specs separately cover both health readers and the boundaries.
*/
const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const hasRedis = Boolean(process.env.REDIS_HOST);
const describeIfDependencies = databaseUrl && hasRedis ? describe : describe.skip;
const thresholdKey = settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds;
const registry = createSettingsRegistry(applicationSettings);
const mutation = { reason: 'W9.4 integration proof', actorUserId: null };

describeIfDependencies('worker heartbeat stale threshold mirror (W9.4)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let redis: Redis;
  let settings: SettingsService;

  beforeAll(() => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl! }),
    });
    redis = createRedisClient(loadRedisConfiguration());
    redis.on('error', () => undefined);
    settings = new SettingsService(
      registry,
      prisma as unknown as PrismaService,
      undefined,
      redis,
    );
  });

  async function cleanUp(): Promise<void> {
    await prisma.appSetting.deleteMany({ where: { key: thresholdKey } });
    await deleteChangeLogRows(prisma as never, {
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: thresholdKey,
      },
    });
    await redis.del(workerHeartbeatStaleSecondsRedisKey);
  }

  beforeEach(async () => {
    resetSettingsSnapshots();
    await cleanUp();
  });

  afterAll(async () => {
    await cleanUp();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('commits to PostgreSQL and repairs the Redis mirror from that authoritative value', async () => {
    await settings.setSettingValue(thresholdKey, 450, mutation);

    await expect(
      prisma.appSetting.findUnique({
        where: { key: thresholdKey },
        select: { value: true },
      }),
    ).resolves.toMatchObject({ value: 450 });
    await expect(redis.get(workerHeartbeatStaleSecondsRedisKey)).resolves.toBe('450');

    // Simulate a stale/bad projection; the cache refresh must read the DB-backed
    // SettingsService value and replace it, never trust Redis as the source.
    await redis.set(workerHeartbeatStaleSecondsRedisKey, '30');
    const cache = new WorkerHeartbeatStaleThresholdCacheService(settings, redis);
    await cache.refresh();

    await expect(redis.get(workerHeartbeatStaleSecondsRedisKey)).resolves.toBe('450');
    cache.onModuleDestroy();
  });
});
