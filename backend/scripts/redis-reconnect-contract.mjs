/* global process */
/*
  W1.11 (`BA-xcut-15`) — real-Redis proof for the reconnect / bounded-wait /
  circuit-breaker contract.

  The unit spec (`redis-client-contract.spec.ts`) proves the *policy object*: the
  schedule is capped, the timeout is set, the breaker opens and closes. What it cannot
  prove is that ioredis actually behaves that way — and the whole finding was about
  behaviour that nobody had measured. So this script measures it, on a Redis that is
  really there and then on a port that is really not.

  Claim 1 — a command on a dead connection is bounded.
    With ioredis defaults (offline queue on, `maxRetriesPerRequest: 20`, default
    backoff) a `GET` against a closed port rejected after ~10.5 s. Every fail-open
    branch in the product is a `try`/`catch` around a Redis call, so that number was
    the wait per request during an outage. The policy must bring it under 2 s.

  Claim 2 — a healthy Redis still works, including the first command.
    `enableOfflineQueue: false` would have rejected the very first command of a
    healthy process (with `lazyConnect: true` the client is in `wait`), so the policy
    deliberately keeps the queue and bounds the wait instead. This is the control
    group that would fail if someone "fixed" it the other way.

  Claim 3 — the reconnect schedule brings the client back without a restart.
    The runbook's recovery path is "Redis comes back and the instance notices"; the
    client must reconnect after the server returns, and the breaker must be able to
    close again (one probe attempt after the window).
*/
import Redis from 'ioredis';
import { createServer, Socket } from 'node:net';

/*
  The policy is imported from the compiled build so the script cannot drift from the
  product. `npm run build` runs before this in CI (the integration job builds first).
*/
const policyModule = await import('../dist/src/common/redis/redis-client-contract.js');
const {
  redisClientPolicyOptions,
  redisCommandTimeoutMs,
  redisReconnectDelayMs,
  redisBreakerOpenMs,
  RedisCircuitBreaker,
} = policyModule;

const host = process.env.REDIS_HOST ?? '127.0.0.1';
const port = Number(process.env.REDIS_PORT ?? 6379);
const failures = [];
const check = (label, condition, detail) => {
  if (condition) {
    process.stdout.write(`  ✓ ${label}\n`);
    return;
  }
  failures.push(label);
  process.stdout.write(`  ✗ ${label}${detail === undefined ? '' : ` — ${detail}`}\n`);
};

/** A port nothing listens on: bind, take the number, close it. */
const deadPort = await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});

const baseOptions = { ...redisClientPolicyOptions(), lazyConnect: true };

/**
 * TCP relay whose upstream can be toggled off and back on without stopping the
 * real Redis service. This lets CI prove that an already-connected ioredis client
 * reconnects itself after a real socket loss, rather than only checking the pure
 * retry schedule.
 */
async function startReconnectProxy() {
  let available = true;
  const sockets = new Set();
  const server = createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    if (!available) {
      client.destroy();
      return;
    }
    const upstream = new Socket();
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    upstream.once('connect', () => {
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.connect(port, host);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    setAvailable(value) {
      available = value;
      if (!value) for (const socket of sockets) socket.destroy();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

process.stdout.write('\n=== 1. healthy Redis: prva komanda i obicna komanda rade ===\n');
{
  const client = new Redis({ host, port, ...baseOptions });
  client.on('error', () => undefined);
  try {
    // "first command on a healthy process" — the case enableOfflineQueue:false broke.
    const value = await client.set('w111:healthy', 'ok');
    check('prva komanda na zdravom Redis-u prolazi', value === 'OK', `set vratio ${String(value)}`);
    check('GET vraca upisano', (await client.get('w111:healthy')) === 'ok');
    check('PING odgovara', (await client.ping()) === 'PONG');
    await client.del('w111:healthy');
  } catch (error) {
    check('prva komanda na zdravom Redis-u prolazi', false, String(error));
  } finally {
    client.disconnect();
  }
}

process.stdout.write('\n=== 2. mrtav Redis: komanda je ogranicena, ne visi 10 sekundi ===\n');
let measuredMs = 0;
{
  const client = new Redis({ host: '127.0.0.1', port: deadPort, ...baseOptions });
  client.on('error', () => undefined);
  const startedAt = Date.now();
  try {
    await client.get('w111:dead');
    check('komanda na mrtvom Redis-u se odbija', false, 'GET je uspio na mrtvom portu');
  } catch {
    measuredMs = Date.now() - startedAt;
    check(
      `odbijena za manje od ${redisCommandTimeoutMs + 1_500} ms (izmjereno ${measuredMs} ms)`,
      measuredMs <= redisCommandTimeoutMs + 1_500,
    );
  } finally {
    client.disconnect();
  }
  // The number the finding is about: ioredis defaults measured ~10.5 s.
  check('brze od ioredis defaulta (10500 ms)', measuredMs < 10_500, `izmjereno ${measuredMs} ms`);
}

process.stdout.write('\n=== 3. stvarni oporavak: isti klijent se vraca nakon prekida veze ===\n');
{
  const proxy = await startReconnectProxy();
  const client = new Redis({ host: '127.0.0.1', port: proxy.port, ...baseOptions });
  client.on('error', () => undefined);
  try {
    const key = 'w111:reconnect';
    check('klijent radi prije prekida', (await client.set(key, 'before')) === 'OK');
    const reconnected = new Promise((resolve, reject) => {
      const timeout = globalThis.setTimeout(() => reject(new Error('reconnect nije stigao u 12 s')), 12_000);
      const onReady = () => {
        globalThis.clearTimeout(timeout);
        resolve();
      };
      client.on('ready', onReady);
      client.once('close', () => {
        // Simuliraj privremeno nedostupan put; sam Redis server ostaje zdrav.
        proxy.setAvailable(false);
        globalThis.setTimeout(() => proxy.setAvailable(true), 700).unref();
      });
    });
    proxy.setAvailable(false);
    await reconnected;
    check('isti ioredis klijent se ponovo povezao bez disconnect/redeploy', client.status === 'ready', `status=${client.status}`);
    check('oporavljeni klijent ponovo izvršava komandu', (await client.ping()) === 'PONG');
    await client.del(key);
  } catch (error) {
    check('isti ioredis klijent se ponovo povezao bez disconnect/redeploy', false, String(error));
  } finally {
    client.disconnect();
    proxy.close();
  }
}

process.stdout.write('\n=== 4. schedule reconnecta: brz i ogranicen ===\n');
{
  const firstDelay = redisReconnectDelayMs(1);
  const lateDelay = redisReconnectDelayMs(100);
  check('prvi reconnect je brz (< 1 s)', firstDelay <= 1_000, `delay=${firstDelay}`);
  check('reconnect je ogranicen (< 5 s na 100. pokusaju)', lateDelay <= 5_000, `delay=${lateDelay}`);
  check(
    'reconnect se nikad ne zaustavlja (ne vraca null)',
    typeof redisReconnectDelayMs(10_000) === 'number',
  );
}

process.stdout.write('\n=== 5. prekidac: otvori se na kvar, propusti jednu probu, zatvori se ===\n');
{
  let now = 1_000;
  const breaker = new RedisCircuitBreaker(() => now);
  check('zatvoren prije kvara', breaker.tryAcquire() === true);
  breaker.recordFailure();
  check('otvoren nakon kvara', breaker.tryAcquire() === false);
  now += redisBreakerOpenMs;
  check('propusta jednu probu nakon prozora', breaker.tryAcquire() === true);
  check('druga istovremena ne prolazi', breaker.tryAcquire() === false);
  breaker.recordSuccess();
  check('zatvara se na uspjeh', breaker.isOpen() === false);
}

process.stdout.write('\n=== 6. politika je stvarno na klijentu, ne samo u modulu ===\n');
{
  const client = new Redis({ host, port, ...baseOptions });
  client.on('error', () => undefined);
  check('commandTimeout je postavljen', client.options.commandTimeout === redisCommandTimeoutMs);
  check('maxRetriesPerRequest je 1 (ne ioredis default 20)', client.options.maxRetriesPerRequest === 1);
  check('retryStrategy je nasa funkcija', typeof client.options.retryStrategy === 'function');
  client.disconnect();
}

if (failures.length > 0) {
  process.stdout.write(`\n✗ redis reconnect contract: ${failures.length} provjera pala\n`);
  for (const failure of failures) process.stdout.write(`  - ${failure}\n`);
  process.exit(1);
}
process.stdout.write(`\n✓ redis reconnect contract: sve provjere prosle (mrtav Redis odbijen za ${measuredMs} ms)\n`);
/*
  Every client above is disconnected in its own `finally`, but a disconnected ioredis
  instance keeps a retry timer until it is reaped; without this the script would hang
  after printing its verdict, and CI would call a proof that passed a timeout.
*/
process.exit(0);
