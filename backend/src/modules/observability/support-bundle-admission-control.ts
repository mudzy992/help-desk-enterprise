import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { redisTokens } from '../../common/redis/redis.tokens';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import {
  supportBundleAdmissionRedisKeys,
  supportBundleGenerationLimits,
} from './support-bundle.limits';
import { SupportBundleRateLimiter } from './support-bundle-rate-limiter';

export type SupportBundleAdmissionLease = {
  readonly signal: AbortSignal;
  readonly release: () => Promise<void>;
};

const renewLeaseScript = [
  'if redis.call(\'GET\', KEYS[1]) == ARGV[1] then',
  '  return redis.call(\'PEXPIRE\', KEYS[1], ARGV[2])',
  'end',
  'return 0',
].join('\n');

const releaseLeaseScript = [
  'if redis.call(\'GET\', KEYS[1]) == ARGV[1] then',
  '  return redis.call(\'DEL\', KEYS[1])',
  'end',
  'return 0',
].join('\n');

/**
 * One Redis deployment-wide lease covers generation and HTTP delivery. Its TTL
 * bounds abandoned locks after a process crash; a heartbeat fences renewal and
 * release by the random lease token, so one replica cannot affect another's lock.
 */
@Injectable()
export class SupportBundleAdmissionControl {
  constructor(
    @Inject(redisTokens.client) private readonly redis: Pick<Redis, 'set' | 'eval' | 'pttl'>,
    private readonly rateLimiter: SupportBundleRateLimiter,
  ) {}

  async acquire(): Promise<SupportBundleAdmissionLease> {
    const token = randomUUID();
    let acquired: string | null;
    try {
      acquired = await this.redis.set(
        supportBundleAdmissionRedisKeys.concurrencyLease,
        token,
        'PX',
        supportBundleGenerationLimits.concurrencyLeaseTtlMs,
        'NX',
      );
    } catch {
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }

    if (acquired !== 'OK') {
      let retryAfterSeconds = 30;
      try {
        const ttlMs = await this.redis.pttl(
          supportBundleAdmissionRedisKeys.concurrencyLease,
        );
        if (Number.isFinite(ttlMs) && ttlMs > 0) {
          retryAfterSeconds = Math.max(1, Math.ceil(ttlMs / 1_000));
        }
      } catch {
        throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
      }
      throw new ObservabilityError(
        observabilityErrorCodes.busy,
        retryAfterSeconds,
      );
    }

    return this.createLease(token);
  }

  async consumeRateLimit(actorUserId: string): Promise<void> {
    try {
      const quota = await this.rateLimiter.consume(actorUserId);
      if (!quota.allowed) {
        throw new ObservabilityError(
          observabilityErrorCodes.rateLimited,
          quota.retryAfterSeconds,
        );
      }
    } catch (error) {
      if (error instanceof ObservabilityError) throw error;
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }
  }

  private createLease(token: string): SupportBundleAdmissionLease {
    const controller = new AbortController();
    let released = false;
    let renewing = false;
    let releasePromise: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (released || renewing) return;
      renewing = true;
      void this.redis
        .eval(
          renewLeaseScript,
          1,
          supportBundleAdmissionRedisKeys.concurrencyLease,
          token,
          String(supportBundleGenerationLimits.concurrencyLeaseTtlMs),
        )
        .then((result) => {
          if (Number(result) !== 1 && !controller.signal.aborted) {
            controller.abort(
              new ObservabilityError(
                observabilityErrorCodes.admissionUnavailable,
              ),
            );
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            controller.abort(
              new ObservabilityError(
                observabilityErrorCodes.admissionUnavailable,
              ),
            );
          }
        })
        .finally(() => {
          renewing = false;
        });
    }, supportBundleGenerationLimits.concurrencyLeaseHeartbeatMs);
    heartbeat.unref();

    return {
      signal: controller.signal,
      release: () => {
        if (releasePromise !== null) return releasePromise;
        released = true;
        clearInterval(heartbeat);
        releasePromise = this.releaseToken(token);
        return releasePromise;
      },
    };
  }

  private async releaseToken(token: string): Promise<void> {
    try {
      await this.redis.eval(
        releaseLeaseScript,
        1,
        supportBundleAdmissionRedisKeys.concurrencyLease,
        token,
      );
    } catch {
      // The lease's bounded TTL is the recovery path if Redis is unavailable here.
    }
  }
}
