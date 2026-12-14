import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { RedisCircuitBreaker } from '../redis/redis-client-contract';
import { redisTokens } from '../redis/redis.tokens';
import {
  principalContextCacheTtlSeconds,
  readCachedPrincipalContext,
  writeCachedPrincipalContext,
  type PrincipalContextCacheClient,
} from './principal-context.cache';
import { loadPrincipalContext } from './load-principal-context';
import {
  getRequestId,
  memoizeRequestPromise,
} from '../request-context/request-context.storage';
import { recordDbQueryTraceLabel } from '../database/db-query-counter';
import type {
  PrincipalAuthoritySnapshot,
  PrincipalContext,
} from './principal-context.types';

// All instances of this loader answer the same per-request question. A shared
// namespace lets guards and services deduplicate even if Nest resolves the
// loader from different module contexts.
const requestMemoNamespace = Object.freeze({});
const principalContextLoadsInFlight = new WeakMap<
  PrismaService,
  Map<string, Promise<PrincipalContext | null>>
>();
type LocalPrincipalContextEntry = {
  readonly context: PrincipalContext;
  readonly expiresAt: number;
};
const localPrincipalContexts = new WeakMap<
  PrismaService,
  Map<string, LocalPrincipalContextEntry>
>();
const maxLocalPrincipalContexts = 512;

function findLocalPrincipalContext(
  prisma: PrismaService,
  userId: string,
  authzVersion: number,
): PrincipalContext | null {
  const entries = localPrincipalContexts.get(prisma);
  const entry = entries?.get(userId);
  if (entries === undefined || entry === undefined) {
    return null;
  }
  if (
    entry.expiresAt <= Date.now() ||
    entry.context.authzVersion !== authzVersion
  ) {
    entries.delete(userId);
    return null;
  }
  entries.delete(userId);
  entries.set(userId, entry);
  return entry.context;
}

function rememberLocalPrincipalContext(
  prisma: PrismaService,
  context: PrincipalContext,
): void {
  let entries = localPrincipalContexts.get(prisma);
  if (entries === undefined) {
    entries = new Map();
    localPrincipalContexts.set(prisma, entries);
  }
  entries.delete(context.subjectId);
  entries.set(context.subjectId, {
    context,
    expiresAt: Date.now() + principalContextCacheTtlSeconds * 1_000,
  });
  while (entries.size > maxLocalPrincipalContexts) {
    const oldestSubjectId = entries.keys().next().value;
    if (oldestSubjectId === undefined) {
      break;
    }
    entries.delete(oldestSubjectId);
  }
}

function loadPrincipalContextSingleFlight(
  prisma: PrismaService,
  userId: string,
  durableAuthority?: PrincipalAuthoritySnapshot,
): Promise<PrincipalContext | null> {
  let inFlightByAuthority = principalContextLoadsInFlight.get(prisma);
  if (inFlightByAuthority === undefined) {
    inFlightByAuthority = new Map();
    principalContextLoadsInFlight.set(prisma, inFlightByAuthority);
  }

  const expectedVersion =
    durableAuthority?.subjectId === userId
      ? durableAuthority.authzVersion
      : 'unfenced';
  const key = `${userId}\u0000${expectedVersion}`;
  const existing = inFlightByAuthority.get(key);
  if (existing !== undefined) {
    return existing;
  }

  const pending = loadPrincipalContext(prisma, userId).finally(() => {
    if (inFlightByAuthority?.get(key) === pending) {
      inFlightByAuthority.delete(key);
    }
  });
  inFlightByAuthority.set(key, pending);
  return pending;
}

/**
 * The one place that reads authorization data (plan §2.2).
 *
 * Order: Redis → database → fill Redis. A Redis failure is a warn and a
 * database read (fail-open, rule 4): authorization is never denied because a
 * cache is down, and it is never skipped because a cache is warm — the payload
 * is only served while its version still matches `User.authzVersion`.
 */
@Injectable()
export class PrincipalContextLoader {
  private readonly logger = new Logger(PrincipalContextLoader.name);
  /**
   * W1.11 (`BA-xcut-15`): one breaker per loader. `PrincipalContextLoader` is a Nest
   * singleton, so in a process this is one answer for the whole instance — which is
   * the truthful scope, because every caller in the instance talks to the same Redis
   * over the same network. It is an instance field rather than a module global so a
   * unit test that wires its own loader cannot inherit another test's outage (the
   * shared singleton did exactly that to `principal-context.loader.spec.ts`).
   */
  private readonly redisBreaker = new RedisCircuitBreaker();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(redisTokens.client) private readonly redis: Redis,
  ) {}

  load(
    subjectId: string,
    durableAuthority?: PrincipalAuthoritySnapshot,
  ): Promise<PrincipalContext | null> {
    const id = subjectId.trim();
    if (id.length === 0) {
      return Promise.resolve(null);
    }
    if (
      durableAuthority?.subjectId === id &&
      (!durableAuthority.isActive || durableAuthority.mustChangePassword)
    ) {
      return Promise.resolve(null);
    }
    // SessionAuthenticationGuard may supply authority read in the same durable
    // session query. Otherwise cache hits still perform the independent DB fence.
    // RoleGuard and services share this request-bound result.
    return memoizeRequestPromise(requestMemoNamespace, id, () =>
      this.loadFromCache(id, durableAuthority),
    );
  }

  /**
   * Bypass every request/process/Redis cache for revocation-sensitive work such
   * as rendering held digest content. The current roles and group memberships
   * are read together in one database snapshot; callers must fail closed on an
   * unavailable read.
   */
  loadAuthoritatively(subjectId: string): Promise<PrincipalContext | null> {
    const id = subjectId.trim();
    if (id.length === 0) {
      return Promise.resolve(null);
    }
    return loadPrincipalContext(this.prisma, id);
  }

  private async loadFromCache(
    id: string,
    durableAuthority?: PrincipalAuthoritySnapshot,
  ): Promise<PrincipalContext | null> {
    const client = await this.cacheClient();
    const localCandidate =
      durableAuthority?.subjectId === id
        ? findLocalPrincipalContext(
            this.prisma,
            id,
            durableAuthority.authzVersion,
          )
        : null;
    const cached = await readCachedPrincipalContext(client, id, {
      localCandidate,
      onMiss: (reason) => {
        tracePrincipalContextCache(`redis_miss_${reason}`);
        /*
          W1.11 (`BA-xcut-15`): the only reason that means "Redis did not answer" is
          `read_error`; the rest are real answers from a working cache. Without this
          the breaker would open on a failure and never close — a cache that came back
          would stay skipped until the process restarted. `no_client` is neutral: it
          means the breaker itself skipped the call, not that Redis answered.
        */
        if (reason === 'read_error') this.redisBreaker.recordFailure();
        else if (reason !== 'no_client') this.redisBreaker.recordSuccess();
      },
      onLocalHit: () => tracePrincipalContextCache('local_pointer_hit'),
    });
    if (cached !== null) {
      this.redisBreaker.recordSuccess();
      const authorityMatches = await this.matchesDurableAuthority(
        id,
        cached,
        durableAuthority,
      );
      tracePrincipalContextCache(
        durableAuthority === undefined
          ? authorityMatches
            ? 'redis_hit_database_fence'
            : 'redis_hit_stale_database_fence'
          : authorityMatches
            ? 'redis_hit_session_fence'
            : 'redis_hit_stale_session_fence',
      );
      if (authorityMatches) {
        rememberLocalPrincipalContext(this.prisma, cached);
        return cached;
      }
    }
    tracePrincipalContextCache('full_database_load');
    const fresh = await loadPrincipalContextSingleFlight(
      this.prisma,
      id,
      durableAuthority,
    );
    if (fresh !== null) {
      rememberLocalPrincipalContext(this.prisma, fresh);
      await writeCachedPrincipalContext(client, fresh, () =>
        tracePrincipalContextCache('redis_write_error'),
      );
    }
    return fresh;
  }

  /**
   * Redis is only a payload cache, never the revocation authority. Every cache
   * hit is fenced by fresh PostgreSQL user state. A session guard can provide
   * the same state from its joined, durable session read; legacy/no-session
   * callers perform the user read here. An unavailable authority fails closed.
   */
  private async matchesDurableAuthority(
    subjectId: string,
    cached: PrincipalContext,
    durableAuthority?: PrincipalAuthoritySnapshot,
  ): Promise<boolean> {
    if (durableAuthority?.subjectId === subjectId) {
      return (
        durableAuthority.isActive &&
        !durableAuthority.mustChangePassword &&
        durableAuthority.authzVersion === cached.authzVersion &&
        cached.isActive &&
        !cached.mustChangePassword
      );
    }
    try {
      const authority = await this.prisma.user.findUnique({
        where: { id: subjectId },
        select: {
          authzVersion: true,
          isActive: true,
          mustChangePassword: true,
        },
      });
      return (
        authority !== null &&
        authority.isActive &&
        !authority.mustChangePassword &&
        authority.authzVersion === cached.authzVersion &&
        cached.isActive &&
        !cached.mustChangePassword
      );
    } catch (error) {
      this.logger.error(
        `authz_authority_unavailable user=${subjectId} decision=deny reason=${describeError(error)}`,
      );
      return false;
    }
  }

  /**
   * W1.11 (`BA-xcut-15`): the authz cache read is the hottest Redis call in the
   * product — once per authenticated request — and until now every request paid the
   * full failure cost while Redis was down (measured: ~10.5 s per command on ioredis
   * defaults; ~250 ms–1.5 s with the bounded client policy). The breaker adds the
   * part a timeout cannot: once Redis has just failed, the next requests skip it
   * entirely for a few seconds instead of each discovering the outage again.
   *
   * The fallback is unchanged — `null` means "read from PostgreSQL", exactly as
   * before. The breaker never denies a request; it only skips a cache that is known
   * to be unreachable right now.
   */
  private async cacheClient(): Promise<PrincipalContextCacheClient | null> {
    if (!this.redisBreaker.tryAcquire()) {
      tracePrincipalContextCache('redis_circuit_open');
      return null;
    }
    try {
      if (this.redis.status === 'wait') {
        await this.redis.connect();
      }
      return this.redis as unknown as PrincipalContextCacheClient;
    } catch (error) {
      this.redisBreaker.recordFailure();
      this.logger.warn(
        `authz_cache_unavailable fallback=database reason=${describeError(error)}`,
      );
      return null;
    }
  }
}

function tracePrincipalContextCache(outcome: string): void {
  if (process.env.DB_QUERY_TRACE === 'true') {
    recordDbQueryTraceLabel(
      getRequestId(),
      `principal_context_cache=${outcome}`,
    );
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
