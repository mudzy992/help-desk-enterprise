import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  SecurityAuditWebhookDelivery,
  type AuditWebhookConfig,
} from './security-audit-webhook.delivery';
import type { AuditWebhookPoster } from './security-audit-webhook.poster';
import { SecurityAuditWebhookPrismaStore } from './security-audit-webhook.store';
import {
  securityAuditWebhookSettleMilliseconds,
  securityAuditWebhookStateId,
} from './security-audit-webhook.constants';
import { auditWebhookEpochCursor } from './security-audit-webhook.batch';
import { resolveAuditWebhookSettledBefore } from './security-audit-webhook.settle';
import { settingKeys } from '../settings/setting-keys';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { auditWebhookKeyId, generateAuditWebhookSecret } from './security-audit-webhook.key';

/*
  W3.22 (`BA-security-audit-webhook-01`) and W3.23 (`BA-security-audit-webhook-02`)
  against a real PostgreSQL.

  The unit specs prove the delivery's decisions; this one proves the storage side
  of the promise the audit asked for: a range skipped after a long outage leaves a
  durable row with its bounds, and a replay after recovery moves that row to
  `REPLAYED` while the receiver gets the original events.

  Every test starts from an empty quarantine, state row and audit slice, so the
  range one test writes cannot leak into the next one's counts.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('audit webhook quarantine (W3.22)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let store: SecurityAuditWebhookPrismaStore;
  const stamp = Date.now();
  const marker = `w322-${stamp}`;
  const now = new Date();

  const config: AuditWebhookConfig = {
    enabled: true,
    url: 'https://siem.example/hook',
    secret: 's3cret',
    previousSecret: '',
    allowInsecureHttp: false,
    allowedTargets: '',
    enabledSince: null,
  };
  // W3.45: these tests are about ranges, settle and leases - not about the key
  // epoch. The state row therefore starts with the key already recorded, so a
  // tick never writes a `key_rotated` audit row into the stream it is exporting.
  const rotationKeyId = auditWebhookKeyId(config.secret);

  // W3.23: the activation watermark is older than the seeded rows, so the first
  // export starts before them instead of at "now minus settle".
  const exportConfig = (secret: string, previousSecret = ''): AuditWebhookConfig => ({
    ...config,
    secret,
    previousSecret,
    enabledSince: new Date(now.getTime() - 3_600_000),
  });

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    store = new SecurityAuditWebhookPrismaStore(prisma as unknown as PrismaService);
  });

  beforeEach(async () => {
    // The harness gives this spec its own database; these three tables are ours.
    await prisma.securityAuditWebhookDeadLetter.deleteMany();
    await prisma.securityAuditWebhookState.deleteMany({ where: { id: securityAuditWebhookStateId } });
    await prisma.auditLog.deleteMany({ where: { entityId: { startsWith: marker } } });
    await prisma.auditLog.deleteMany({
      where: { action: auditLogActions.securityAuditWebhookKeyRotated },
    });
    await prisma.appSetting.deleteMany({
      where: { key: settingKeys.privateSecurityAuditWebhookEnabled },
    });
  });

  afterAll(async () => {
    await prisma.securityAuditWebhookDeadLetter.deleteMany();
    await prisma.securityAuditWebhookState.deleteMany({ where: { id: securityAuditWebhookStateId } });
    await prisma.auditLog.deleteMany({ where: { entityId: { startsWith: marker } } });
    await prisma.appSetting.deleteMany({
      where: { key: settingKeys.privateSecurityAuditWebhookEnabled },
    });
    await prisma.$disconnect();
  });

  /** Rows old enough to be settled (`settle` is 10 s), ordered by `createdAt`. */
  async function seedRows(count: number, ageSeconds: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const row = await prisma.auditLog.create({
        data: {
          action: 'auth.login_failed',
          entityType: 'user',
          entityId: `${marker}-${ageSeconds}-${index}`,
          metadata: { attempt: index },
          requestId: `req-${marker}-${ageSeconds}-${index}`,
          hash: `${marker}-hash-${ageSeconds}-${index}`,
          hashVersion: 6,
          chainPartition: 'global',
          createdAt: new Date(now.getTime() - ageSeconds * 1000 + index),
        },
      });
      ids.push(row.id);
    }
    return ids;
  }

  function deliveryWith(
    deliveredConfig: AuditWebhookConfig,
    post: AuditWebhookPoster,
  ): SecurityAuditWebhookDelivery {
    return new SecurityAuditWebhookDelivery(store, { load: async () => deliveredConfig } as never, post);
  }

  const failingPoster = () =>
    jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async () => ({
      ok: false as const,
      code: 'HTTP_503',
    }));

  it('writes one durable row per range, idempotent on the range key', async () => {
    const ids = await seedRows(2, 200);
    const from = { createdAt: new Date(now.getTime() - 300_000), id: 'w322-range-start' };
    const to = { createdAt: new Date(now.getTime() - 198_000), id: ids[1] };
    const input = {
      from,
      to,
      eventCount: 2,
      firstEventId: ids[0],
      lastEventId: ids[1],
      reason: 'GIVE_UP',
      lastErrorCode: 'HTTP_503',
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
    await store.quarantineRange(input);
    await store.quarantineRange(input);

    const rows = await prisma.securityAuditWebhookDeadLetter.findMany({
      where: { rangeKey: `w322-range-start..${ids[1]}` },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventCount: 2, state: 'PENDING', lastErrorCode: 'HTTP_503' });

    const pending = await store.listPendingQuarantine(5);
    expect(pending.map((range) => range.id)).toContain(rows[0].id);
    const batch = await store.findQuarantineBatch(
      { id: rows[0].id, from, to, eventCount: 2, expiresAt: input.expiresAt },
      from,
      10,
    );
    expect(batch.map((row) => row.id)).toEqual(ids);
  });

  it('leaves a quarantined range behind instead of a bare counter when the give-up fires', async () => {
    const ids = await seedRows(3, 120);
    await prisma.securityAuditWebhookState.create({
      data: {
        id: securityAuditWebhookStateId,
        activeKeyId: rotationKeyId,
        keyRotationsTotal: 1n,
        cursorCreatedAt: new Date(now.getTime() - 150_000),
        cursorId: 'w322-before-rows',
        pendingSince: new Date(now.getTime() - 25 * 60 * 60 * 1000),
      },
    });

    const result = await deliveryWith(config, failingPoster()).runTick(now);
    expect(result).toMatchObject({ status: 'failed', code: 'HTTP_503' });

    const quarantined = await prisma.securityAuditWebhookDeadLetter.findFirst({
      where: { firstEventId: ids[0] },
    });
    expect(quarantined).not.toBeNull();
    expect(quarantined).toMatchObject({
      state: 'PENDING',
      firstEventId: ids[0],
      lastEventId: ids[2],
      eventCount: 3,
      reason: 'GIVE_UP',
      lastErrorCode: 'HTTP_503',
    });
    expect(quarantined!.expiresAt.getTime()).toBeGreaterThan(now.getTime());

    const state = await prisma.securityAuditWebhookState.findUniqueOrThrow({
      where: { id: securityAuditWebhookStateId },
    });
    expect(state.cursorId).toBe(ids[2]);
    expect(state.quarantinedTotal).toBe(1n);
  });

  it('replays the quarantined events after the receiver recovers and marks the range replayed', async () => {
    const ids = await seedRows(3, 90);
    await prisma.securityAuditWebhookState.create({
      data: {
        id: securityAuditWebhookStateId,
        activeKeyId: rotationKeyId,
        keyRotationsTotal: 1n,
        cursorCreatedAt: new Date(now.getTime() - 120_000),
        cursorId: 'w322-before-replay-rows',
        pendingSince: new Date(now.getTime() - 25 * 60 * 60 * 1000),
      },
    });
    await deliveryWith(config, failingPoster()).runTick(now);
    const quarantined = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { firstEventId: ids[0] },
    });

    const sent: string[][] = [];
    const ok = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async ({ body }) => {
      sent.push((JSON.parse(body) as { events: { id: string }[] }).events.map((event) => event.id));
      return { ok: true as const };
    });

    const later = new Date(now.getTime() + 5 * 60_000);
    await deliveryWith(config, ok).runTick(later);

    const replayed = await prisma.securityAuditWebhookDeadLetter.findUniqueOrThrow({
      where: { id: quarantined.id },
    });
    expect(replayed.state).toBe('REPLAYED');
    expect(replayed.replayedEvents).toBe(3);
    expect(replayed.missingEvents).toBe(0);
    expect(replayed.replayedAt).not.toBeNull();
    // The receiver got the original events, not a marker or a summary.
    expect(sent.flat()).toEqual(expect.arrayContaining(ids));

    const state = await prisma.securityAuditWebhookState.findUniqueOrThrow({
      where: { id: securityAuditWebhookStateId },
    });
    expect(state.replayedTotal).toBe(1n);
  });

  it('keeps the range pending when the receiver is still down', async () => {
    const ids = await seedRows(2, 60);
    await prisma.securityAuditWebhookState.create({
      data: {
        id: securityAuditWebhookStateId,
        activeKeyId: rotationKeyId,
        keyRotationsTotal: 1n,
        cursorCreatedAt: new Date(now.getTime() - 90_000),
        cursorId: 'w322-before-still-down',
        pendingSince: new Date(now.getTime() - 25 * 60 * 60 * 1000),
      },
    });
    await deliveryWith(config, failingPoster()).runTick(now);
    const later = new Date(now.getTime() + 60_000);
    await deliveryWith(config, failingPoster()).runTick(later);

    const quarantined = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { firstEventId: ids[0] },
    });
    expect(quarantined.state).toBe('PENDING');
    // The second tick tried the replay against the same dead receiver and left
    // the range where it was, with the attempt recorded.
    expect(quarantined.replayAttempts).toBe(1);
  });

  it('starts the first export at the activation watermark, not at "now minus settle" (W3.23)', async () => {
    // The operator switched the export on 120 s ago; the first tick is running
    // now. Everything written after the switch must be exported, and nothing
    // written before it.
    const activatedAt = new Date(now.getTime() - 120_000);
    await prisma.appSetting.create({
      data: {
        key: settingKeys.privateSecurityAuditWebhookEnabled,
        value: true,
        scope: 'PRIVATE',
        description: 'test',
        updatedAt: activatedAt,
      },
    });
    const before = await seedRows(1, 180);
    const alignment = await seedRows(2, 100);
    await prisma.securityAuditWebhookState.create({
      data: { id: securityAuditWebhookStateId },
    });

    const sent: string[][] = [];
    const ok = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async ({ body }) => {
      sent.push((JSON.parse(body) as { events: { id: string }[] }).events.map((event) => event.id));
      return { ok: true as const };
    });
    await deliveryWith({ ...config, enabledSince: activatedAt }, ok).runTick(now);

    expect(sent.flat()).toEqual(alignment);
    expect(sent.flat()).not.toContain(before[0]);
  });

  it('counts the quarantine for the status card and the alarm', async () => {
    const counts = await store.countQuarantine();
    expect(counts).toEqual({ pending: 0, expired: 0 });
  });

  /*
    W3.43 (`BA-security-audit-webhook-05`): the acceptance criterion is about two
    ticks at once. The first holds the lease while its POST is still in flight;
    the second must find the row owned and do nothing - not a second send, not a
    counter reset, not a cursor moved under the first one.
  */
  it('lets exactly one of two parallel ticks send (W3.43)', async () => {
    const ids = await seedRows(3, 90);
    await prisma.securityAuditWebhookState.create({
      data: { id: securityAuditWebhookStateId, activeKeyId: rotationKeyId, keyRotationsTotal: 1n },
    });

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const heldPost = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
      async () => {
        await gate;
        return { ok: true as const };
      },
    );
    const secondPost = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
      async () => ({ ok: true as const }),
    );

    // The activation watermark has to sit before the seeded rows, otherwise the
    // first tick starts its cursor at the newest settled row and there is nothing
    // to send - which would make this test pass for the wrong reason.
    const anchored: AuditWebhookConfig = { ...config, enabledSince: new Date(now.getTime() - 600_000) };
    const first = deliveryWith(anchored, heldPost).runTick(now);
    // Wait until the first tick owns the row: the store is the only thing that
    // can tell us, and polling it is exactly what a second worker would see.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const held = await store.loadState();
      if (held.lockOwner !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const second = await deliveryWith(anchored, secondPost).runTick(now);
    expect(second).toEqual({ status: 'busy' });
    expect(secondPost).not.toHaveBeenCalled();

    release();
    expect(await first).toEqual({ status: 'sent', events: 3 });

    const finalState = await store.loadState();
    expect(finalState.lockOwner).toBeNull();
    expect(finalState.lockUntil).toBeNull();
    expect(finalState.sentTotal).toBe(3n);
    expect(finalState.cursor?.id).toBe(ids[ids.length - 1]);
  });

  /*
    W3.42 (`BA-security-audit-webhook-04`): the acceptance criterion of the
    finding is a long transaction, so this test holds a real one open for longer
    than the settle window and checks the two horizons against the database
    itself:

    - `now - settle` (the old bound) already contains the row another session
      committed meanwhile, so the old tick would export it and move the cursor
      past the open transaction's older `createdAt`;
    - the commit-order horizon (`min(now - settle, xact_start)`) contains
      neither, so the cursor cannot move;
    - once the transaction commits, both rows are exported in `createdAt` order.
  */
  it('does not move the cursor past a transaction that is still open (W3.42)', async () => {
    const settle = securityAuditWebhookSettleMilliseconds;
    const startedAt = new Date();
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let inserted: () => void = () => undefined;
    const insertedSignal = new Promise<void>((resolve) => {
      inserted = resolve;
    });

    const slowTransaction = prisma.$transaction(
      async (tx) => {
        const created = await tx.auditLog.create({
          data: {
            action: 'auth.w342_slow',
            entityType: 'user',
            entityId: `${marker}-w342-slow`,
            hash: `${marker}-w342-slow-hash`,
            hashVersion: 6,
            chainPartition: 'global',
          },
        });
        inserted();
        await gate;
        return created.id;
      },
      { timeout: 60_000, maxWait: 20_000 },
    );

    await insertedSignal;
    // Another session commits while the slow transaction is still open, with a
    // `createdAt` a few seconds after the slow transaction started.
    const fastRow = await prisma.auditLog.create({
      data: {
        action: 'auth.w342_fast',
        entityType: 'user',
        entityId: `${marker}-w342-fast`,
        hash: `${marker}-w342-fast-hash`,
        hashVersion: 6,
        chainPartition: 'global',
        createdAt: new Date(startedAt.getTime() + 3_000),
      },
    });

    // Hold the transaction past the settle window - the only state in which the
    // old bound and the commit-order bound disagree.
    const holdUntil = startedAt.getTime() + settle + 3_500;
    const remaining = holdUntil - Date.now();
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }

    const checkedAt = new Date();
    const open = await store.openTransactions();
    expect(open.unreadable).toBe(0);
    expect(open.oldest).not.toBeNull();
    const horizon = resolveAuditWebhookSettledBefore({
      now: checkedAt,
      settleMilliseconds: settle,
      openTransactions: open,
    });
    const wallClockHorizon = new Date(checkedAt.getTime() - settle);
    expect(horizon.getTime()).toBeLessThan(wallClockHorizon.getTime());

    const withWallClock = await store.findBatch(auditWebhookEpochCursor, wallClockHorizon, 50);
    expect(withWallClock.map((candidate) => candidate.id)).toContain(fastRow.id);
    const commitSafe = await store.findBatch(auditWebhookEpochCursor, horizon, 50);
    expect(commitSafe.map((candidate) => candidate.id)).not.toContain(fastRow.id);

    releaseGate();
    const slowId = await slowTransaction;

    const afterCommit = await store.findBatch(
      auditWebhookEpochCursor,
      new Date(Date.now() - settle),
      50,
    );
    expect(afterCommit.map((candidate) => candidate.id)).toEqual([slowId, fastRow.id]);
  });

  /*
    W3.44 (`BA-security-audit-webhook-06`): the state half of "job failed + visible
    alarm". The tick fails after it owns the row, so the failure has to land in
    the row the status card and the stalled alarm read - and the lease has to be
    given back, otherwise the next tick would sit out its whole TTL.
  */
  it('records an infrastructure failure durably and releases the lease (W3.44)', async () => {
    await seedRows(2, 90);
    await prisma.securityAuditWebhookState.create({
      data: { id: securityAuditWebhookStateId, activeKeyId: rotationKeyId, keyRotationsTotal: 1n },
    });

    const flaky = new SecurityAuditWebhookPrismaStore(prisma as unknown as PrismaService);
    flaky.openTransactions = async () => {
      throw Object.assign(new Error('connection reset'), {
        name: 'PrismaClientInitializationError',
      });
    };
    const post = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async () => ({
      ok: true as const,
    }));
    const subject = new SecurityAuditWebhookDelivery(
      flaky,
      {
        load: async () => ({ ...config, enabledSince: new Date(now.getTime() - 600_000) }),
      } as never,
      post,
    );

    await expect(subject.runTick(now)).rejects.toMatchObject({ code: 'TICK_STATE_DB_ERROR' });

    const state = await prisma.securityAuditWebhookState.findUnique({
      where: { id: securityAuditWebhookStateId },
    });
    expect(state?.lastErrorCode).toBe('TICK_STATE_DB_ERROR');
    expect(state?.failedTotal).toBe(1n);
    expect(state?.pendingSince).not.toBeNull();
    expect(state?.sentTotal).toBe(0n);
    expect(state?.lockOwner).toBeNull();
    expect(state?.lockUntil).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  /*
    W3.45 (`BA-security-audit-webhook-07`) on the storage side: the rotation is a
    row in the state (key id, time, counter) plus one audit row that proves it,
    and the cursor is untouched - a rotation must not drop or duplicate a batch.
  */
  describe('key epoch (W3.45)', () => {
    const cleanRotations = () =>
      prisma.auditLog.deleteMany({
        where: { action: auditLogActions.securityAuditWebhookKeyRotated },
      });

    beforeEach(async () => {
      await cleanRotations();
      // These tests are about the rotation itself: start from "no key recorded".
      await prisma.securityAuditWebhookState.updateMany({
        where: { id: securityAuditWebhookStateId },
        data: { activeKeyId: null, keyRotatedAt: null, keyRotationsTotal: 0n },
      });
    });
    afterAll(cleanRotations);

    const okPoster = () =>
      jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async () => ({
        ok: true as const,
      }));

    const readState = () =>
      prisma.securityAuditWebhookState.findUniqueOrThrow({
        where: { id: securityAuditWebhookStateId },
      });

    it('writes the active key, its time and the counter, and audits it without the secret', async () => {
      const secret = generateAuditWebhookSecret();
      const keyId = auditWebhookKeyId(secret);
      await seedRows(1, 200);
      // W3.23: an activation watermark older than the rows, so the first export
      // starts before them instead of at "now minus settle".
      const result = await deliveryWith(exportConfig(secret), okPoster()).runTick(now);
      expect(result).toMatchObject({ status: 'sent', events: 1 });

      const state = await readState();
      expect(state.activeKeyId).toBe(keyId);
      expect(state.keyRotationsTotal).toBe(1n);
      expect(state.keyRotatedAt).not.toBeNull();

      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: auditLogActions.securityAuditWebhookKeyRotated, entityId: keyId },
      });
      expect(audit.metadata).toMatchObject({ keyId, previousKeyId: null, graceKeyPresent: false });
      // The whole point of the redaction: the secret never reaches the audit chain.
      expect(JSON.stringify(audit)).not.toContain(secret);
    });

    it('records a rotation once, and keeps the cursor so nothing is replayed', async () => {
      const first = generateAuditWebhookSecret();
      await seedRows(1, 200);
      await deliveryWith(exportConfig(first), okPoster()).runTick(now);
      const firstState = await readState();
      const cursorAfterFirst = { at: firstState.cursorCreatedAt, id: firstState.cursorId };

      // Same key again: no second rotation row.
      await seedRows(1, 150);
      await deliveryWith(exportConfig(first), okPoster()).runTick(now);
      expect((await readState()).keyRotationsTotal).toBe(1n);

      // New key: one more row, previous id kept, cursor untouched.
      const second = generateAuditWebhookSecret();
      await seedRows(1, 100);
      await deliveryWith(exportConfig(second, first), okPoster()).runTick(now);

      const state = await readState();
      expect(state.keyRotationsTotal).toBe(2n);
      expect(state.activeKeyId).toBe(auditWebhookKeyId(second));
      // The cursor moved forward over the batch that was sent after the rotation;
      // it was neither reset (a replay) nor pushed to the newest row (a drop).
      expect(state.cursorCreatedAt?.getTime() ?? 0).toBeGreaterThan(
        cursorAfterFirst.at?.getTime() ?? 0,
      );

      const rotation = await prisma.auditLog.findFirstOrThrow({
        where: {
          action: auditLogActions.securityAuditWebhookKeyRotated,
          entityId: auditWebhookKeyId(second),
        },
      });
      expect(rotation.metadata).toMatchObject({
        keyId: auditWebhookKeyId(second),
        previousKeyId: auditWebhookKeyId(first),
        graceKeyPresent: true,
      });
    });

    it('accepts two ticks racing on the same key without a duplicate rotation', async () => {
      const secret = generateAuditWebhookSecret();
      await seedRows(2, 200);
      // The row itself is created once, before the race: `upsert` on a missing
      // primary key is an insert race the test is not about.
      await store.loadState();
      const rotatedConfig = exportConfig(secret);
      await Promise.all([
        deliveryWith(rotatedConfig, okPoster()).runTick(now),
        deliveryWith(rotatedConfig, okPoster()).runTick(now),
      ]);

      const rows = await prisma.auditLog.count({
        where: {
          action: auditLogActions.securityAuditWebhookKeyRotated,
          entityId: auditWebhookKeyId(secret),
        },
      });
      // The lease lets one tick win; the guard in `updateMany` makes the counter
      // reflect the truth even if it did not.
      expect(rows).toBe(1);
      expect((await readState()).keyRotationsTotal).toBe(1n);
    });
  });
  /*
    W3.46 (`BA-security-audit-webhook-08`) against the real table: a row the
    outbound contract refuses becomes one durable quarantine row naming that
    exact event, the stream keeps moving, and a secret written into the audit
    chain by mistake never reaches the receiver.
  */
  describe('outbound payload contract (W3.46)', () => {
    const poison = () =>
      prisma.auditLog.create({
        data: {
          action: 'auth.w346_unknown',
          entityType: 'user',
          entityId: `${marker}-poison`,
          metadata: { token: 'never-leaves' },
          requestId: `req-${marker}-poison`,
          hash: `${marker}-poison-hash`,
          hashVersion: 6,
          chainPartition: 'global',
          createdAt: new Date(now.getTime() - 200_000),
        },
      });

    const secretRow = () =>
      prisma.auditLog.create({
        data: {
          action: 'auth.login_failed',
          entityType: 'user',
          entityId: `${marker}-secret`,
          // `provider` is inside the schema, the token inside it is not allowed
          // to leave the system.
          metadata: { reason: 'bad-password', provider: { token: 'never-leaves' } },
          requestId: `req-${marker}-secret`,
          hash: `${marker}-secret-hash`,
          hashVersion: 6,
          chainPartition: 'global',
          createdAt: new Date(now.getTime() - 190_000),
        },
      });

    it('quarantines the refused row by id, and exports the rows around it', async () => {
      const rejected = await poison();
      const healthy = await seedRows(1, 180);
      const sent: string[][] = [];
      const post = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
        async ({ body }) => {
          sent.push((JSON.parse(body) as { events: { id: string }[] }).events.map((e) => e.id));
          return { ok: true as const };
        },
      );

      const result = await deliveryWith(exportConfig('s3cret'), post).runTick(now);

      expect(result).toEqual({ status: 'sent', events: 1 });
      const quarantined = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
        where: { firstEventId: rejected.id },
      });
      expect(quarantined).toMatchObject({
        reason: 'PAYLOAD_REJECTED',
        lastErrorCode: 'PAYLOAD_SCHEMA_UNKNOWN',
        eventCount: 1,
        state: 'PENDING',
      });
      expect(quarantined.fromId).toBe(rejected.id);
      expect(quarantined.toId).toBe(rejected.id);
      expect(sent.flat()).toEqual([...healthy]);
      // Nothing named the payload in the body.
      expect(JSON.stringify(sent)).not.toContain(rejected.id);
    });

    it('redacts a secret before it leaves, and still delivers the event', async () => {
      const row = await secretRow();
      const bodies: string[] = [];
      const post = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
        async ({ body }) => {
          bodies.push(body);
          return { ok: true as const };
        },
      );

      const result = await deliveryWith(exportConfig('s3cret'), post).runTick(now);

      expect(result).toEqual({ status: 'sent', events: 1 });
      const body = bodies.join('\n');
      expect(body).toContain(row.id);
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain('never-leaves');
      // The row itself is untouched in the audit chain - only the export redacts.
      const stored = await prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } });
      expect(JSON.stringify(stored.metadata)).toContain('never-leaves');
    });
  });

});
