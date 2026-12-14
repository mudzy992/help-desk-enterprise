import {
  RedisCircuitBreaker,
  RedisCircuitOpenError,
  bullMqRedisPolicyOptions,
  redisBreakerOpenMs,
  redisClientPolicyOptions,
  redisCommandTimeoutMs,
  redisReconnectDelayMs,
  redisReconnectInitialDelayMs,
  redisReconnectMaxDelayMs,
  withRedisBreaker,
} from './redis-client-contract';

describe('redis reconnect / offline queue / circuit breaker contract (W1.11, BA-xcut-15)', () => {
  describe('reconnect schedule', () => {
    it('prvi pokusaj ceka initial, pa se cekanje duplo povecava', () => {
      expect(redisReconnectDelayMs(1)).toBe(redisReconnectInitialDelayMs);
      expect(redisReconnectDelayMs(2)).toBe(redisReconnectInitialDelayMs * 2);
      expect(redisReconnectDelayMs(3)).toBe(redisReconnectInitialDelayMs * 4);
      expect(redisReconnectDelayMs(4)).toBe(redisReconnectInitialDelayMs * 8);
    });

    it('ima gornju granicu — instanca koja je prezivjela ispad ne ceka minutama', () => {
      expect(redisReconnectDelayMs(50)).toBe(redisReconnectMaxDelayMs);
      // 2^(times-1) bi bio Infinity; min() mora ostati konacan broj.
      expect(Number.isFinite(redisReconnectDelayMs(2000))).toBe(true);
      expect(redisReconnectDelayMs(2000)).toBe(redisReconnectMaxDelayMs);
    });

    it('nikad ne vraca null — reconnect se ne zaustavlja, Redis se vraca sam', () => {
      // ioredis prekida reconnect ako strategija vrati null; runbook
      // (`ops/runbook/redis-down.md`) racuna na to da instanca primijeti povratak.
      for (const attempt of [1, 5, 100, 10_000]) {
        expect(typeof redisReconnectDelayMs(attempt)).toBe('number');
      }
    });

    it('neispravan broj pokusaja ne baca i vraca prvo cekanje', () => {
      expect(redisReconnectDelayMs(0)).toBe(redisReconnectInitialDelayMs);
      expect(redisReconnectDelayMs(-3)).toBe(redisReconnectInitialDelayMs);
      expect(redisReconnectDelayMs(Number.NaN)).toBe(redisReconnectInitialDelayMs);
    });
  });

  describe('shared client policy', () => {
    it('ogranicava cekanje komande — izmjereno 10.5 s sa ioredis defaultima', () => {
      /*
        Nalaz (W1.11): mjereno na zatvorenom portu, `GET` sa ioredis defaultima
        (offline queue on, maxRetriesPerRequest 20, default backoff) odbije se tek
        nakon 10538 ms. Svaka fail-open grana u proizvodu je try/catch oko Redis
        poziva — pa je prekid rada bio ~10 s cekanja po zahtjevu prije fallbacka.
      */
      expect(redisClientPolicyOptions().commandTimeout).toBe(redisCommandTimeoutMs);
      expect(redisCommandTimeoutMs).toBeLessThanOrEqual(1_500);
      expect(redisCommandTimeoutMs).toBeLessThan(10_000);
    });

    it('ogranicava broj reconnect pokusaja po komandi', () => {
      expect(redisClientPolicyOptions().maxRetriesPerRequest).toBe(1);
    });

    it('offline queue OSTAJE ukljucen — iskljucivanje bi odbilo prvu komandu zdravog procesa', () => {
      /*
        Ovo je zabiljezena zamka, ne propust: `enableOfflineQueue: false` uz
        `lazyConnect: true` odbija prvu komandu i na zdravom Redis-u (izmjereno:
        odbijeno nakon 2 ms, status `connecting`), a odbilo bi i komandu izdatu tokom
        kratkog reconnecta. Problem nije red, nego neogranicen red — i to rjesava
        commandTimeout. Politika zato NE postavlja enableOfflineQueue.
      */
      expect('enableOfflineQueue' in redisClientPolicyOptions()).toBe(false);
    });

    it('veze retry strategiju na ugovor o reconnectu', () => {
      const policy = redisClientPolicyOptions();
      expect(policy.retryStrategy(1)).toBe(redisReconnectDelayMs(1));
      expect(policy.retryStrategy(99)).toBe(redisReconnectMaxDelayMs);
    });

    it('realtime adapter dobija isti reconnect bez per-command ceiling-a', () => {
      /*
        Adapterovi publish/subscribe klijenti su dugovjecni i njihove komande nisu
        request-scoped: PUBLISH koji sleti 200 ms kasnije tokom reconnecta je
        isporucen dogadjaj, ne spor page load. 1.5 s ceiling bi svaki reconnect
        pretvorio u izgubljene cross-instance emite.
      */
      const adapter = redisClientPolicyOptions({ forRealtimeAdapter: true });
      expect(adapter.commandTimeout).toBeUndefined();
      expect(adapter.maxRetriesPerRequest).toBe(1);
      expect(adapter.retryStrategy(1)).toBe(redisReconnectDelayMs(1));
    });
  });

  describe('BullMQ policy', () => {
    it('zadrzava maxRetriesPerRequest: null — posao u toku ne smije biti odbacen', () => {
      /*
        Suprotna politika od dijeljenog klijenta, namjerno: worker koji je usred
        posla mora sacekati Redis, a ne izgubiti posao. BullMQ zahtijeva null.
      */
      expect(bullMqRedisPolicyOptions().maxRetriesPerRequest).toBeNull();
      expect(bullMqRedisPolicyOptions().retryStrategy(1)).toBe(redisReconnectDelayMs(1));
    });
  });

  describe('circuit breaker', () => {
    it('zatvoren je dok nema kvara i propusta pozive', () => {
      const breaker = new RedisCircuitBreaker(() => 1_000);
      expect(breaker.isOpen()).toBe(false);
      expect(breaker.tryAcquire()).toBe(true);
      expect(breaker.snapshot()).toMatchObject({ state: 'closed', nextAttemptAtMs: null });
    });

    it('kvar ga otvara i tada se Redis ne dira do isteka prozora', () => {
      const now = 1_000;
      const breaker = new RedisCircuitBreaker(() => now);
      breaker.recordFailure();
      expect(breaker.isOpen()).toBe(true);
      expect(breaker.tryAcquire()).toBe(false);
      expect(breaker.snapshot()).toMatchObject({
        state: 'open',
        nextAttemptAtMs: 1_000 + redisBreakerOpenMs,
        consecutiveFailures: 1,
      });
    });

    it('nakon isteka prozora propusta tacno jedan probni pokusaj', () => {
      let now = 1_000;
      const breaker = new RedisCircuitBreaker(() => now);
      breaker.recordFailure();
      now += redisBreakerOpenMs;
      // Prvi pozivalac dobija probu...
      expect(breaker.tryAcquire()).toBe(true);
      // ...a ostali u istom trenutku ne jure svi na Redis koji je mozda jos pao.
      expect(breaker.tryAcquire()).toBe(false);
    });

    it('uspjeh zatvara prekidac i brise broj uzastopnih padova', () => {
      const breaker = new RedisCircuitBreaker(() => 5_000);
      breaker.recordFailure();
      breaker.recordFailure();
      expect(breaker.snapshot().consecutiveFailures).toBe(2);
      breaker.recordSuccess();
      expect(breaker.isOpen()).toBe(false);
      expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
    });
  });

  describe('withRedisBreaker', () => {
    it('vraca rezultat i biljezi uspjeh', async () => {
      const breaker = new RedisCircuitBreaker();
      await expect(withRedisBreaker(async () => 'vrijednost', { breaker })).resolves.toBe('vrijednost');
      expect(breaker.snapshot().state).toBe('closed');
    });

    it('kvar otvara prekidac i prosljedjuje gresku pozivaocu', async () => {
      const breaker = new RedisCircuitBreaker();
      await expect(
        withRedisBreaker(async () => {
          throw new Error('ECONNREFUSED');
        }, { breaker }),
      ).rejects.toThrow('ECONNREFUSED');
      expect(breaker.isOpen()).toBe(true);
    });

    it('dok je otvoren ne poziva Redis uopste i baca RedisCircuitOpenError', async () => {
      const breaker = new RedisCircuitBreaker();
      breaker.recordFailure();
      const run = jest.fn(async () => 'nikad');
      const onSkipped = jest.fn();
      await expect(withRedisBreaker(run, { breaker, onSkipped })).rejects.toBeInstanceOf(RedisCircuitOpenError);
      expect(run).not.toHaveBeenCalled();
      expect(onSkipped).toHaveBeenCalledTimes(1);
    });

    it('prekidac fail-open: otvoren znaci "predji na fallback", nikad "odbij zahtjev"', async () => {
      /*
        Ovo nije samo test implementacije nego granica nalaza: breaker smije uciniti
        samo to da pozivalac preskoci Redis i uzme svoj fallback (baza, in-memory
        limiter). Ako bi breaker bacao odbijenicu koju pozivalac ne hvata, Redis pad
        bi postao pad API-ja — suprotno `ops/runbook/redis-down.md`.
      */
      const breaker = new RedisCircuitBreaker();
      breaker.recordFailure();
      const fallback = 'iz-baze';
      const resolved = await withRedisBreaker(async () => 'iz-redisa', { breaker }).catch(() => fallback);
      expect(resolved).toBe(fallback);
    });
  });
});
