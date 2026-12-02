import {
  RetentionLease,
  RetentionLeaseLostError,
  retentionLeaseKey,
  retentionLeaseRenewMs,
  retentionLeaseTtlMs,
  type LeaseRedis,
} from './retention-lease';

/*
  W3.14 (`BA-privacy-03`). The retention lock used to be `SET key '1' PX 30min NX`
  with a plain `DEL` in `finally`:

  * the TTL was shorter than the 240-minute run budget, so a long run kept
    deleting after it had lost the lock;
  * the value carried no owner, so an expired worker's `finally` deleted the lock
    the next worker had just taken.

  These tests pin the lease that replaces it: a token per acquisition, renewal
  that only the owner can perform, compare-and-delete release, and a `keepAlive`
  that refuses to continue once the key belongs to somebody else.
*/

/** A Redis stand-in with the same three calls the lease uses, plus a clock. */
class FakeRedis implements LeaseRedis {
  readonly values = new Map<string, { token: string; expiresAt: number }>();
  readonly scripts: string[] = [];
  now = 1_000_000;

  async set(key: string, value: string, _mode: 'PX', ttlMs: number, condition: 'NX') {
    if (condition === 'NX' && this.values.has(key) && this.values.get(key)!.expiresAt > this.now) {
      return null;
    }
    this.values.set(key, { token: value, expiresAt: this.now + ttlMs });
    return 'OK' as const;
  }

  async eval(script: string, _numberOfKeys: number, key: string, ...args: (string | number)[]) {
    this.scripts.push(script.trim());
    const entry = this.values.get(key);
    const alive = entry !== undefined && entry.expiresAt > this.now;
    const [token, ttl] = args;
    if (script.includes('PEXPIRE')) {
      if (!alive || entry.token !== token) return 0;
      entry.expiresAt = this.now + Number(ttl);
      return 1;
    }
    if (script.includes('DEL')) {
      if (!alive || entry.token !== token) return 0;
      this.values.delete(key);
      return 1;
    }
    throw new Error('unexpected script');
  }

  /** Advance the fake clock: the lease TTL is real and can run out. */
  advance(ms: number) {
    this.now += ms;
  }

  holder(key: string): string | null {
    const entry = this.values.get(key);
    return entry !== undefined && entry.expiresAt > this.now ? entry.token : null;
  }
}

describe('RetentionLease (W3.14)', () => {
  const category = 'attachments';
  const key = retentionLeaseKey(category);

  it('writes a token, not a flag, and refuses a second holder', async () => {
    const redis = new FakeRedis();
    const first = await RetentionLease.acquire(redis, category, { now: redis.now });
    expect(first).not.toBeNull();
    expect(redis.holder(key)).toBe(first!.token);
    expect(first!.token.length).toBeGreaterThan(8);

    const second = await RetentionLease.acquire(redis, category, { now: redis.now });
    expect(second).toBeNull();
    expect(redis.holder(key)).toBe(first!.token);
  });

  it('lets only the owner renew, and keeps a job longer than the TTL exclusive', async () => {
    const redis = new FakeRedis();
    const owner = (await RetentionLease.acquire(redis, category, {
      now: redis.now,
      ttlMs: 60_000,
      renewMs: 20_000,
    }))!;

    // A run that would outlive the TTL ten times over: each `keepAlive` pushes the
    // expiry out, so the key never lapses and nobody else can take it.
    for (let elapsed = 0; elapsed < 600_000; elapsed += 20_000) {
      redis.advance(20_000);
      await owner.keepAlive(redis.now);
      expect(redis.holder(key)).toBe(owner.token);
      expect(await RetentionLease.acquire(redis, category, { now: redis.now })).toBeNull();
    }

    // Somebody else's token cannot extend it, even while the key is alive.
    const stranger = await RetentionLease.acquire(redis, 'sessions', { now: redis.now });
    expect(stranger).not.toBeNull();
    redis.values.set(key, { token: 'other-worker', expiresAt: redis.now + 60_000 });
    expect(await owner.renew()).toBe(false);
  });

  it('stops the run when the lease was lost instead of letting it keep deleting', async () => {
    const redis = new FakeRedis();
    const owner = (await RetentionLease.acquire(redis, category, {
      now: redis.now,
      ttlMs: 60_000,
      renewMs: 20_000,
    }))!;
    redis.advance(20_000);
    await expect(owner.keepAlive(redis.now)).resolves.toBeUndefined();

    // The key was taken over (TTL lapse + a new worker, or an operator flush).
    redis.values.set(key, { token: 'new-worker', expiresAt: redis.now + 60_000 });
    redis.advance(20_000);
    await expect(owner.keepAlive(redis.now)).rejects.toBeInstanceOf(RetentionLeaseLostError);
    await expect(owner.keepAlive(redis.now)).rejects.toThrow('retention_lease_lost:attachments');
  });

  it('releases only its own lease — a stale owner cannot delete the new one', async () => {
    const redis = new FakeRedis();
    const stale = (await RetentionLease.acquire(redis, category, {
      now: redis.now,
      ttlMs: 60_000,
      renewMs: 20_000,
    }))!;

    // Its TTL lapses and a fresh worker takes the same category.
    redis.advance(61_000);
    const fresh = (await RetentionLease.acquire(redis, category, { now: redis.now }))!;
    expect(fresh.token).not.toBe(stale.token);

    // The old `finally` used plain `DEL`: it would have removed the new lease here.
    expect(await stale.release()).toBe(false);
    expect(redis.holder(key)).toBe(fresh.token);
    expect(await fresh.release()).toBe(true);
    expect(redis.holder(key)).toBeNull();
  });

  it('uses compare-and-pexpire and compare-and-delete, never a blind DEL', async () => {
    const redis = new FakeRedis();
    const lease = (await RetentionLease.acquire(redis, category, { now: redis.now, renewMs: 0 }))!;
    await lease.renew();
    await lease.release();

    expect(redis.scripts).toHaveLength(2);
    for (const script of redis.scripts) {
      expect(script).toContain("redis.call('GET', KEYS[1]) == ARGV[1]");
    }
    expect(redis.scripts[0]).toContain("redis.call('PEXPIRE'");
    expect(redis.scripts[1]).toContain("redis.call('DEL'");
  });

  it('keeps the defaults an operator can reason about', () => {
    // The lease outlives a whole batch and dies quickly after a crash; the renewal
    // window is a third of the TTL, so one slow batch cannot let the key lapse.
    expect(retentionLeaseTtlMs).toBe(5 * 60_000);
    expect(retentionLeaseRenewMs).toBeLessThan(retentionLeaseTtlMs / 2);
  });
});
