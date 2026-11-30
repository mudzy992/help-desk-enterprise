import { PrismaPg } from '@prisma/adapter-pg';
import type Redis from 'ioredis';
import { PrismaClient } from '../../generated/prisma/client';
import { PasskeyChallengeStoreProvider } from '../authentication/security/passkey-challenge.store';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import { IdentityPasskeyService, stepUpMarkerKey } from './identity-passkey.service';
import { encodeStepUpMarker, stepUpMarkerVersion } from './step-up-marker';
import { stepUpPurposes } from './step-up-purposes';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfRedisAndDatabase =
  url && process.env.REDIS_HOST?.trim() ? describe : describe.skip;

/*
  W2.53 (`BA-security-09`): the marker branches with the **real** adapters — Redis for the marker,
  PostgreSQL for the state it is compared against.

  The audit names three branches that were only ever exercised with doubles:

    1. **verify/consume race** — two consumers of the same marker. The store consumes with
       `MULTI/GET/DEL`, so exactly one must win; a double can only prove the call, not the atomicity.
    2. **purpose epoch** — a marker minted for one registered purpose must not satisfy another.
       The key contains the purpose, and the purpose comes from the server registry.
    3. **role/credential epoch** — the marker records `authzVersion` and the credential row it was
       minted for; bumping the version (any role change), deleting the credential or deactivating
       the subject must fail closed, and the marker must still be consumed (single use, even on a
       failed check) so a stolen marker cannot be retried.

  Runs in the CI integration job, where Redis and PostgreSQL are both present; skipped otherwise.
*/
describeIfRedisAndDatabase('step-up marker race and epoch (integration)', () => {
  jest.setTimeout(30_000);

  let prisma: PrismaClient;
  let redis: Redis;
  let provider: PasskeyChallengeStoreProvider;
  let service: IdentityPasskeyService;
  const stamp = `${process.pid}-${Date.now()}`;
  const prefix = `it-w253-${stamp}`;

  let userId = '';
  let credentialRowId = '';

  const purpose = stepUpPurposes.bulkPasswordReset;
  const otherPurpose = stepUpPurposes.identity;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    redis = createRedisClient(loadRedisConfiguration());
    redis.on('error', () => undefined);
    provider = new PasskeyChallengeStoreProvider(redis);
    service = new IdentityPasskeyService(
      prisma as never,
      provider,
      // The two collaborators the marker consumer never touches.
      {} as never,
      {} as never,
    );
    const user = await prisma.user.create({
      data: {
        email: `step-up-race-${stamp}@example.invalid`,
        displayName: 'Step-up race subject',
        isLocalOnly: true,
        isActive: true,
      },
    });
    userId = user.id;
    const credential = await prisma.userPasskeyCredential.create({
      data: {
        userId,
        credentialId: `cred-${prefix}`,
        publicKey: 'pk',
      },
    });
    credentialRowId = credential.id;
  });

  afterAll(async () => {
    // Only this suite's namespace: the CI Redis is shared with the other integration suites.
    const keys = await redis.keys(`*webauthn:step-ok:${prefix}*`).catch(() => [] as string[]);
    if (keys.length > 0) await redis.del(...keys).catch(() => undefined);
    await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
    redis.disconnect();
    await prisma.$disconnect();
  });

  function sessionId(name: string): string {
    return `${prefix}-${name}`;
  }

  /** What `POST /security/identity/passkey/verify` leaves behind, written the same way. */
  async function mint(session: string, purposeName: string, options: { authzVersion?: number; subjectId?: string } = {}) {
    const subject = await prisma.user.findUniqueOrThrow({
      where: { id: options.subjectId ?? userId },
      select: { authzVersion: true },
    });
    await provider.store.set(
      stepUpMarkerKey(session, purposeName),
      encodeStepUpMarker({
        v: stepUpMarkerVersion,
        subjectId: options.subjectId ?? userId,
        credentialRowId,
        authzVersion: options.authzVersion ?? subject.authzVersion,
        issuedAt: new Date().toISOString(),
      }),
      120,
    );
  }

  it('lets exactly one of two concurrent consumers spend the same marker', async () => {
    const session = sessionId('race');
    await mint(session, purpose);

    const results = await Promise.all([
      service.consumeFreshConfirmation(session, purpose, userId),
      service.consumeFreshConfirmation(session, purpose, userId),
    ]);

    expect(results.filter((value) => value === true)).toHaveLength(1);
    // And the marker is gone: a third consumer cannot read a copy left behind by the race.
    await expect(service.consumeFreshConfirmation(session, purpose, userId)).resolves.toBe(false);
  });

  it('does not let a marker minted for one purpose satisfy another', async () => {
    const session = sessionId('purpose');
    await mint(session, otherPurpose);

    await expect(service.consumeFreshConfirmation(session, purpose, userId)).resolves.toBe(false);
    // The other purpose's own marker is untouched by the failed attempt.
    await expect(service.consumeFreshConfirmation(session, otherPurpose, userId)).resolves.toBe(true);
  });

  it('fails closed and still burns the marker after the role epoch moves', async () => {
    const session = sessionId('epoch');
    await mint(session, purpose);

    // Any role change bumps `authzVersion`; the marker is compared against the current value.
    await prisma.user.update({ where: { id: userId }, data: { authzVersion: { increment: 1 } } });

    await expect(service.consumeFreshConfirmation(session, purpose, userId)).resolves.toBe(false);
    await expect(provider.store.peek(stepUpMarkerKey(session, purpose))).resolves.toBeNull();
  });

  it('fails closed and still burns the marker when the credential row is gone', async () => {
    const session = sessionId('credential');
    const away = await prisma.user.create({
      data: {
        email: `step-up-race-away-${stamp}@example.invalid`,
        displayName: 'Step-up race subject (second)',
        isLocalOnly: true,
        isActive: true,
      },
    });
    try {
      const credential = await prisma.userPasskeyCredential.create({
        data: { userId: away.id, credentialId: `cred-away-${prefix}`, publicKey: 'pk' },
      });
      await provider.store.set(
        stepUpMarkerKey(session, purpose),
        encodeStepUpMarker({
          v: stepUpMarkerVersion,
          subjectId: away.id,
          credentialRowId: credential.id,
          authzVersion: 0,
          issuedAt: new Date().toISOString(),
        }),
        120,
      );
      await prisma.userPasskeyCredential.delete({ where: { id: credential.id } });

      await expect(service.consumeFreshConfirmation(session, purpose, away.id)).resolves.toBe(false);
      await expect(provider.store.peek(stepUpMarkerKey(session, purpose))).resolves.toBeNull();
    } finally {
      await prisma.user.delete({ where: { id: away.id } }).catch(() => undefined);
    }
  });

  it('rejects a marker whose subject is not the caller', async () => {
    const session = sessionId('subject');
    const stranger = await prisma.user.create({
      data: {
        email: `step-up-race-stranger-${stamp}@example.invalid`,
        displayName: 'Step-up stranger',
        isLocalOnly: true,
        isActive: true,
      },
    });
    try {
      await mint(session, purpose, { subjectId: stranger.id });
      await expect(service.consumeFreshConfirmation(session, purpose, userId)).resolves.toBe(false);
    } finally {
      await prisma.user.delete({ where: { id: stranger.id } }).catch(() => undefined);
    }
  });
});
