import { createHmac } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  globalHttpRateLimitTokens,
  type GlobalHttpRateLimitConfiguration,
} from '../../common/global-http-policy/global-http-rate-limit.configuration';
import { redisTokens } from '../../common/redis/redis.tokens';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import {
  supportBundleActorWindowKey,
  supportBundleAdmissionRedisKeys,
  supportBundleRateLimitPolicy,
  type SupportBundleRateLimitPolicy,
} from './support-bundle.limits';

export const supportBundleAdmissionTokens = {
  rateLimitPolicy: Symbol('SupportBundleRateLimitPolicy'),
} as const;

const actorHmacDomain = 'help-desk-enterprise:support-bundle-rate-limit:v1\0';
const overflowField = '__support_bundle_overflow__';

/**
 * Atomically enforces a deployment cooldown and a per-actor budget in Redis.
 * Actor identities are HMACed; blocked traffic does not add fields or increment
 * counters, and one overflow field caps cardinality when the actor ceiling fills.
 */
@Injectable()
export class SupportBundleRateLimiter {
  private readonly policy: SupportBundleRateLimitPolicy;

  constructor(
    @Inject(redisTokens.client) private readonly redis: Pick<Redis, 'eval'>,
    @Inject(globalHttpRateLimitTokens.configuration)
    private readonly configuration: GlobalHttpRateLimitConfiguration,
    @Optional()
    @Inject(supportBundleAdmissionTokens.rateLimitPolicy)
    policy: SupportBundleRateLimitPolicy = supportBundleRateLimitPolicy,
  ) {
    this.policy = policy;
  }

  async consume(
    actorUserId: string,
    nowMs = Date.now(),
  ): Promise<{ readonly allowed: true } | {
    readonly allowed: false;
    readonly retryAfterSeconds: number;
  }> {
    const keySecret = this.configuration.keySecret;
    if (keySecret === null || actorUserId.length === 0) {
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }

    const windowMs = this.policy.actorWindowSeconds * 1_000;
    const windowIndex = Math.floor(nowMs / windowMs);
    const actorWindowKey = supportBundleActorWindowKey(
      this.policy.actorWindowSeconds,
      windowIndex,
    );
    const actorFingerprint = createHmac('sha256', keySecret)
      .update(actorHmacDomain)
      .update(actorUserId)
      .digest('hex');

    let raw: unknown;
    try {
      raw = await this.redis.eval(
        consumeSupportBundleQuotaScript,
        2,
        supportBundleAdmissionRedisKeys.globalRateLimit,
        actorWindowKey,
        actorFingerprint,
        overflowField,
        String(this.policy.maximumTrackedActorsPerWindow),
        String(this.policy.globalCooldownSeconds),
        String(
          this.policy.actorWindowSeconds +
            this.policy.redisKeyExpiryGraceSeconds,
        ),
      );
    } catch {
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }

    if (!Array.isArray(raw) || raw.length < 3) {
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }
    const allowed = Number(raw[0]);
    const reason = Number(raw[1]);
    const retryAfterSeconds = Number(raw[2]);
    if (
      (allowed !== 0 && allowed !== 1) ||
      ![0, 1, 2].includes(reason) ||
      !Number.isSafeInteger(retryAfterSeconds) ||
      retryAfterSeconds < 0
    ) {
      throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
    }
    if (allowed === 1 && reason === 0) return { allowed: true };
    if (allowed === 0 && (reason === 1 || reason === 2)) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, retryAfterSeconds),
      };
    }
    throw new ObservabilityError(observabilityErrorCodes.admissionUnavailable);
  }
}

const consumeSupportBundleQuotaScript = [
  'local global_key = KEYS[1]',
  'local actor_key = KEYS[2]',
  'local actor = ARGV[1]',
  'local overflow = ARGV[2]',
  'local maximum_actors = tonumber(ARGV[3])',
  'local global_cooldown = tonumber(ARGV[4])',
  'local actor_ttl = tonumber(ARGV[5])',
  'local global_ttl = redis.call(\'TTL\', global_key)',
  'if global_ttl ~= -2 then',
  '  if global_ttl < 0 then redis.call(\'EXPIRE\', global_key, global_cooldown); global_ttl = global_cooldown end',
  '  return {0, 1, math.max(global_ttl, 1)}',
  'end',
  'local field = actor',
  'if redis.call(\'HEXISTS\', actor_key, actor) == 0 then',
  '  local tracked = redis.call(\'HLEN\', actor_key) - redis.call(\'HEXISTS\', actor_key, overflow)',
  '  if tracked >= maximum_actors then field = overflow end',
  'end',
  'local current = tonumber(redis.call(\'HGET\', actor_key, field) or \'0\')',
  'if current >= 1 then',
  '  local actor_ttl_left = redis.call(\'TTL\', actor_key)',
  '  if actor_ttl_left < 0 then redis.call(\'EXPIRE\', actor_key, actor_ttl); actor_ttl_left = actor_ttl end',
  '  return {0, 2, math.max(actor_ttl_left, 1)}',
  'end',
  'redis.call(\'HINCRBY\', actor_key, field, 1)',
  'if redis.call(\'TTL\', actor_key) < 0 then redis.call(\'EXPIRE\', actor_key, actor_ttl) end',
  'redis.call(\'SET\', global_key, \'1\', \'EX\', global_cooldown)',
  'return {1, 0, 0}',
].join('\n');
