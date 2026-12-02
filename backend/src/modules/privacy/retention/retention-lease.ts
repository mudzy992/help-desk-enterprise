import { randomUUID } from 'node:crypto';

/*
  W3.14 (`BA-privacy-03`): the retention lock used to be `SET <key> '1' PX 30min
  NX` and a plain `DEL` in `finally`.

  Two things were wrong with it, and both were invisible until the run outlived
  the TTL:

  * the TTL (30 min) was shorter than the run budget (240 min), so a long
    destructive run **lost** its lock while it was still deleting;
  * the lock had no owner, so the release could not tell whose lock it held: a
    worker whose lease had already expired deleted the *next* worker's lock and
    two runs then walked the same tables.

  This module replaces the flag with a lease: the value is a per-acquisition
  token, renewal is a compare-and-pexpire (only the owner can extend its own
  key), and release is a compare-and-delete. A worker that lost the lease stops
  instead of assuming it still holds it.
*/

/** Crash recovery window: a dead worker's lease is gone within this time. */
export const retentionLeaseTtlMs = 5 * 60_000;
/** Renew often enough that one slow batch cannot let the key expire. */
export const retentionLeaseRenewMs = 90_000;

const lockKeyPrefix = 'privacy:retention:lock:';

/** Only the owner may extend the key, and only it may delete it. */
const renewScript = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

const releaseScript = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

/** The slice of ioredis the lease needs; a fake implements the same three calls. */
export interface LeaseRedis {
  set(key: string, value: string, mode: 'PX', ttlMs: number, condition: 'NX'): Promise<'OK' | null>;
  eval(script: string, numberOfKeys: number, key: string, ...args: (string | number)[]): Promise<unknown>;
}

export class RetentionLeaseLostError extends Error {
  constructor(readonly category: string) {
    super(`retention_lease_lost:${category}`);
    this.name = 'RetentionLeaseLostError';
  }
}

export function retentionLeaseKey(category: string): string {
  return `${lockKeyPrefix}${category}`;
}

/**
 * A held retention lease.
 *
 * `keepAlive` is called before every destructive batch: it renews the key when
 * the renewal window has passed and throws `RetentionLeaseLostError` when the
 * key no longer belongs to this token — the run must stop, not keep deleting
 * under a lock somebody else now holds.
 */
export class RetentionLease {
  private constructor(
    private readonly redis: LeaseRedis,
    readonly category: string,
    readonly token: string,
    readonly key: string,
    private readonly ttlMs: number,
    private readonly renewMs: number,
    private lastRenewedAt: number,
  ) {}

  /** `null` means another worker holds the lease right now. */
  static async acquire(
    redis: LeaseRedis,
    category: string,
    options: {
      readonly token?: string;
      readonly ttlMs?: number;
      readonly renewMs?: number;
      readonly now?: number;
    } = {},
  ): Promise<RetentionLease | null> {
    const token = options.token ?? randomUUID();
    const ttlMs = options.ttlMs ?? retentionLeaseTtlMs;
    const renewMs = options.renewMs ?? retentionLeaseRenewMs;
    const key = retentionLeaseKey(category);
    const claimed = await redis.set(key, token, 'PX', ttlMs, 'NX');
    if (claimed !== 'OK') return null;
    return new RetentionLease(redis, category, token, key, ttlMs, renewMs, options.now ?? Date.now());
  }

  /** Extend the lease. `false` means this token no longer owns the key. */
  async renew(): Promise<boolean> {
    const extended = await this.redis.eval(renewScript, 1, this.key, this.token, this.ttlMs);
    const owned = Number(extended) === 1;
    if (owned) this.lastRenewedAt = Date.now();
    return owned;
  }

  /** Renew only when due; throw when the lease was lost in the meantime. */
  async keepAlive(now: number = Date.now()): Promise<void> {
    if (now - this.lastRenewedAt < this.renewMs) return;
    if (!(await this.renew())) throw new RetentionLeaseLostError(this.category);
    this.lastRenewedAt = now;
  }

  /** Compare-and-delete: a stale owner cannot delete somebody else's lease. */
  async release(): Promise<boolean> {
    const released = await this.redis.eval(releaseScript, 1, this.key, this.token);
    return Number(released) === 1;
  }
}
