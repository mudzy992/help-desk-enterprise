import { createHmac } from 'node:crypto';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import {
  supportBundleAdmissionRedisKeys,
  supportBundleActorWindowKey,
  supportBundleGenerationLimits,
  supportBundleRateLimitPolicy,
} from './support-bundle.limits';
import { SupportBundleRateLimiter } from './support-bundle-rate-limiter';
import { observabilityErrorCodes } from './observability.constants';

const keySecret = Buffer.alloc(32, 0x5a);
const rateConfiguration = {
  enabled: true,
  windowSeconds: 60,
  requestsPerWindow: 3_000,
  healthRequestsPerWindow: 300,
  keySecret,
};

describe('SupportBundleRateLimiter', () => {
  it('uses a shared bounded Redis window and HMAC actor identity', async () => {
    const redis = { eval: jest.fn().mockResolvedValue([1, 0, 0]) };
    const limiter = new SupportBundleRateLimiter(
      redis as never,
      rateConfiguration,
    );
    const now = 1_800_000_000_000;

    await expect(limiter.consume('super-admin-42', now)).resolves.toEqual({
      allowed: true,
    });

    const [script, keyCount, globalKey, actorKey, fingerprint] =
      redis.eval.mock.calls[0] as [string, number, string, string, string];
    expect(script).toContain("redis.call('HINCRBY'");
    expect(script).toContain('maximum_actors');
    expect(keyCount).toBe(2);
    expect(globalKey).toBe(supportBundleAdmissionRedisKeys.globalRateLimit);
    expect(actorKey).toBe(
      supportBundleActorWindowKey(
        supportBundleRateLimitPolicy.actorWindowSeconds,
        Math.floor(now / (supportBundleRateLimitPolicy.actorWindowSeconds * 1_000)),
      ),
    );
    expect(fingerprint).toBe(
      createHmac('sha256', keySecret)
        .update('help-desk-enterprise:support-bundle-rate-limit:v1\0')
        .update('super-admin-42')
        .digest('hex'),
    );
    expect(JSON.stringify(redis.eval.mock.calls)).not.toContain('super-admin-42');
  });

  it('returns a bounded retry delay when the Redis quota is exhausted', async () => {
    const redis = { eval: jest.fn().mockResolvedValue([0, 2, 73]) };
    const limiter = new SupportBundleRateLimiter(
      redis as never,
      rateConfiguration,
    );

    await expect(limiter.consume('super-admin-42', 1_800_000_000_000)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 73,
    });
  });

  it('fails closed when a shared HMAC identity key is unavailable or Redis fails', async () => {
    const missingKeyRedis = { eval: jest.fn() };
    const failedRedisClient = {
      eval: jest.fn().mockRejectedValue(new Error('redis unavailable')),
    };
    const missingKey = new SupportBundleRateLimiter(missingKeyRedis as never, {
      ...rateConfiguration,
      keySecret: null,
    });
    const failedRedis = new SupportBundleRateLimiter(
      failedRedisClient as never,
      rateConfiguration,
    );

    await expect(missingKey.consume('super-admin-42')).rejects.toMatchObject({
      code: observabilityErrorCodes.admissionUnavailable,
    });
    await expect(failedRedis.consume('super-admin-42')).rejects.toMatchObject({
      code: observabilityErrorCodes.admissionUnavailable,
    });
    expect(missingKeyRedis.eval).not.toHaveBeenCalled();
    expect(failedRedisClient.eval).toHaveBeenCalledTimes(1);
  });
});

describe('SupportBundleAdmissionControl', () => {
  it('holds a unique Redis lease until cleanup and renews only its own lease', async () => {
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
      pttl: jest.fn().mockResolvedValue(30_000),
    };
    const rateLimiter = {
      consume: jest.fn().mockResolvedValue({ allowed: true }),
    };
    const admission = new SupportBundleAdmissionControl(
      redis as never,
      rateLimiter as never,
    );
    const lease = await admission.acquire();

    expect(redis.set).toHaveBeenCalledWith(
      supportBundleAdmissionRedisKeys.concurrencyLease,
      expect.any(String),
      'PX',
      supportBundleGenerationLimits.concurrencyLeaseTtlMs,
      'NX',
    );
    expect(rateLimiter.consume).not.toHaveBeenCalled();
    await admission.consumeRateLimit('super-admin-42');
    expect(rateLimiter.consume).toHaveBeenCalledWith('super-admin-42');
    expect(lease.signal.aborted).toBe(false);

    await lease.release();
    await lease.release();

    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval.mock.calls[0]?.[0]).toContain("redis.call('DEL'");
  });

  it('aborts the export if the Redis lease is lost or cannot be renewed', async () => {
    jest.useFakeTimers();
    try {
      const redis = {
        set: jest.fn().mockResolvedValue('OK'),
        eval: jest.fn().mockResolvedValue(0),
        pttl: jest.fn().mockResolvedValue(30_000),
      };
      const rateLimiter = {
        consume: jest.fn().mockResolvedValue({ allowed: true }),
      };
      const admission = new SupportBundleAdmissionControl(
        redis as never,
        rateLimiter as never,
      );
      const lease = await admission.acquire();

      await jest.advanceTimersByTimeAsync(
        supportBundleGenerationLimits.concurrencyLeaseHeartbeatMs,
      );
      expect(lease.signal.aborted).toBe(true);
      expect(lease.signal.reason).toMatchObject({
        code: observabilityErrorCodes.admissionUnavailable,
      });
      await lease.release();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects overlapping exports before quota or archive work starts', async () => {
    const redis = {
      set: jest.fn().mockResolvedValue(null),
      eval: jest.fn(),
      pttl: jest.fn().mockResolvedValue(12_000),
    };
    const rateLimiter = { consume: jest.fn() };
    const admission = new SupportBundleAdmissionControl(
      redis as never,
      rateLimiter as never,
    );

    await expect(admission.acquire()).rejects.toMatchObject({
      code: observabilityErrorCodes.busy,
      retryAfterSeconds: 12,
    });
    expect(rateLimiter.consume).not.toHaveBeenCalled();
  });

  it('maps per-actor cooldown denial and lets the caller release its lease', async () => {
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
      pttl: jest.fn().mockResolvedValue(1_000),
    };
    const rateLimiter = {
      consume: jest.fn().mockResolvedValue({
        allowed: false,
        retryAfterSeconds: 90,
      }),
    };
    const admission = new SupportBundleAdmissionControl(
      redis as never,
      rateLimiter as never,
    );
    const lease = await admission.acquire();

    await expect(admission.consumeRateLimit('super-admin-42')).rejects.toMatchObject({
      code: observabilityErrorCodes.rateLimited,
      retryAfterSeconds: 90,
    });
    await lease.release();
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval.mock.calls[0]?.[0]).toContain("redis.call('DEL'");
  });

  it('does not expose infrastructure failures or leave a live lease when quota storage fails', async () => {
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockRejectedValue(new Error('secret redis endpoint detail')),
      pttl: jest.fn().mockResolvedValue(1_000),
    };
    const rateLimiter = {
      consume: jest
        .fn()
        .mockRejectedValue(new Error('secret Redis endpoint detail')),
    };
    const admission = new SupportBundleAdmissionControl(
      redis as never,
      rateLimiter as never,
    );
    const lease = await admission.acquire();

    await expect(admission.consumeRateLimit('super-admin-42')).rejects.toMatchObject({
      code: observabilityErrorCodes.admissionUnavailable,
    });
    await lease.release();
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });
});
