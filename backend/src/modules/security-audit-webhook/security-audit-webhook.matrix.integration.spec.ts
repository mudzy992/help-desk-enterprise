import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  SecurityAuditWebhookDelivery,
  type AuditWebhookConfig,
  type AuditWebhookStore,
} from './security-audit-webhook.delivery';
import {
  createAuditWebhookPoster,
  type AuditWebhookPoster,
  type AuditWebhookRequestInput,
} from './security-audit-webhook.poster';
import { SecurityAuditWebhookPrismaStore } from './security-audit-webhook.store';
import {
  securityAuditWebhookStateId,
  securityAuditWebhookPayloadQuarantineReason,
} from './security-audit-webhook.constants';
import { auditWebhookKeyId } from './security-audit-webhook.key';
import { signAuditWebhookBody } from './security-audit-webhook.batch';
import { buildAuditWebhookStatus } from './security-audit-webhook.status-model';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { settingKeys } from '../settings/setting-keys';

/*
  W3.47 (`BA-security-audit-webhook-09`): the exchange matrix against a real
  PostgreSQL.

  Everything before this spec proved one decision at a time (pure helpers, a fake
  store, a fake poster). This one runs the **real** store, the **real** delivery
  and the **real** poster transport against the database, with the receiver
  replaced by a controllable function, and checks the promises an operator
  actually relies on:

  - the backlog leaves and the cursor is committed only after the answer;
  - two workers never both send, a dead worker's lease is taken over;
  - a failure keeps the cursor, a give-up range is durable, a replay closes it;
  - a refused payload leaves a one-row range and does not stop the stream;
  - each batch is signed with the key it names, and a rotation falls back to the
    previous key exactly once;
  - a crash between "receiver accepted" and "cursor written" costs a duplicate,
    never a loss (the receiver dedupes on `event.id`).

  One suite, one database, one `now`: the tests are ordered in the file the way
  they read, and each one starts from an empty quarantine, an empty state row and
  an audit slice nobody else writes to.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('audit webhook exchange matrix (W3.47)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient;
  let store: SecurityAuditWebhookPrismaStore;
  const stamp = Date.now();
  const marker = `w347-${stamp}`;
  const now = new Date();

  // Two real secrets (32 characters, the policy floor); the ids are derived, not
  // configured - exactly what the receiver would do.
  const secretA = 'vTx3Qm9pLrz2Kd7WbYf4Nc8HsA6Je1Ug';
  const secretB = 'Fi8dQu2XzR5oTb7NwEy1Kc4Vm9Ls3AgH';
  const keyA = auditWebhookKeyId(secretA);
  const keyB = auditWebhookKeyId(secretB);

  const exportConfig = (overrides: Partial<AuditWebhookConfig> = {}): AuditWebhookConfig => ({
    enabled: true,
    url: 'https://siem.example/hook',
    secret: secretA,
    previousSecret: '',
    allowInsecureHttp: false,
    allowedTargets: '',
    // W3.23: the activation watermark is older than the seeded rows, so the first
    // export starts before them instead of at "now minus settle".
    enabledSince: new Date(now.getTime() - 3_600_000),
    ...overrides,
  });

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    store = new SecurityAuditWebhookPrismaStore(prisma as unknown as PrismaService);
  });

  async function clean(): Promise<void> {
    await prisma.securityAuditWebhookDeadLetter.deleteMany({
      where: { firstEventId: { in: await markerRowIds() } },
    });
    await prisma.auditLog.deleteMany({ where: { entityId: { startsWith: marker } } });
    await prisma.auditLog.deleteMany({
      where: {
        action: auditLogActions.securityAuditWebhookKeyRotated,
        entityId: { in: [keyA, keyB] },
      },
    });
    await prisma.securityAuditWebhookState.deleteMany({ where: { id: securityAuditWebhookStateId } });
    await prisma.appSetting.deleteMany({
      where: { key: settingKeys.privateSecurityAuditWebhookEnabled },
    });
  }

  async function markerRowIds(): Promise<string[]> {
    const rows = await prisma.auditLog.findMany({
      where: { entityId: { startsWith: marker } },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async function seedState(data: {
    cursor?: { createdAt: Date; id: string };
    pendingSince?: Date | null;
    activeKeyId?: string | null;
  } = {}): Promise<void> {
    await prisma.securityAuditWebhookState.create({
      data: {
        id: securityAuditWebhookStateId,
        cursorCreatedAt: data.cursor?.createdAt ?? null,
        cursorId: data.cursor?.id ?? null,
        pendingSince: data.pendingSince ?? null,
        // W3.45: the key is already recorded, so a tick signs with it instead of
        // writing a rotation row into the stream this suite scans.
        activeKeyId: data.activeKeyId === undefined ? keyA : data.activeKeyId,
        keyRotationsTotal: 1n,
      },
    });
  }

  beforeEach(async () => {
    await clean();
    await seedState();
  });

  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  let sequence = 0;
  async function seedRow(options: {
    action?: string;
    metadata?: unknown;
    ageSeconds?: number;
  } = {}): Promise<string> {
    sequence += 1;
    // Insertion order is event order: every row is one millisecond newer than the
    // previous one, so a test reads the ids in the order the export must send them.
    const ageSeconds = options.ageSeconds ?? 600;
    const row = await prisma.auditLog.create({
      data: {
        action: options.action ?? 'auth.login_failed',
        entityType: 'user',
        entityId: `${marker}-${sequence}`,
        metadata: (options.metadata ?? { reason: 'bad-password' }) as never,
        requestId: `req-${marker}-${sequence}`,
        hash: `${marker}-hash-${sequence}`,
        hashVersion: 6,
        chainPartition: 'global',
        createdAt: new Date(now.getTime() - ageSeconds * 1000 + sequence),
      },
    });
    return row.id;
  }

  type Call = { readonly secret: string; readonly body: string };

  const capturingPoster = (): { post: AuditWebhookPoster; calls: Call[] } => {
    const calls: Call[] = [];
    const post = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
      async (input) => {
        calls.push({ secret: input.secret, body: input.body });
        return { ok: true as const };
      },
    );
    return { post, calls };
  };

  const failingPoster = (code: string): AuditWebhookPoster =>
    jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async () => ({
      ok: false as const,
      code,
    }));

  const deliveryWith = (
    config: AuditWebhookConfig,
    post: AuditWebhookPoster,
    overrides: Partial<AuditWebhookStore> = {},
  ): SecurityAuditWebhookDelivery => {
    const scoped: AuditWebhookStore =
      Object.keys(overrides).length === 0
        ? store
        : (new Proxy(store, {
            get: (target, property: string | symbol) =>
              property in overrides
                ? (overrides as Record<string | symbol, unknown>)[property]
                : Reflect.get(target as object, property),
          }) as AuditWebhookStore);
    return new SecurityAuditWebhookDelivery(
      scoped,
      { load: async () => config } as never,
      post,
    );
  };

  const readState = () =>
    prisma.securityAuditWebhookState.findUniqueOrThrow({
      where: { id: securityAuditWebhookStateId },
    });

  const eventIds = (body: string): string[] =>
    (JSON.parse(body) as { events: { id: string }[] }).events.map((event) => event.id);

  it('sends the backlog end to end and commits the cursor only behind it', async () => {
    const ids = [await seedRow(), await seedRow(), await seedRow()];
    const { post, calls } = capturingPoster();

    const result = await deliveryWith(exportConfig(), post).runTick(now);

    expect(result).toEqual({ status: 'sent', events: 3 });
    expect(calls).toHaveLength(1);
    expect(eventIds(calls[0].body)).toEqual(ids);

    const state = await readState();
    expect(state.cursorId).toBe(ids[2]);
    expect(state.sentTotal).toBe(3n);
    expect(state.failedTotal).toBe(0n);
    expect(state.lockOwner).toBeNull();
    expect(state.activeKeyId).toBe(keyA);

    // The card the operator sees is built from the same row.
    const status = buildAuditWebhookStatus({
      enabled: true,
      now,
      state: await store.loadState(),
      quarantine: await store.countQuarantine(),
    });
    expect(status).toMatchObject({ state: 'ok', sentTotal: '3', droppedTotal: '0', lastErrorCode: null });
    expect(status.key).toMatchObject({ id: keyA, rotations: expect.any(String) });
  });

  it('lets exactly one of two parallel ticks send, and takes over a dead lease', async () => {
    const ids = [await seedRow(), await seedRow()];
    const { post, calls } = capturingPoster();
    const first = deliveryWith(exportConfig(), post).runTick(now);
    const second = deliveryWith(exportConfig(), post).runTick(now);

    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.status).sort()).toEqual(['busy', 'sent']);
    expect(calls).toHaveLength(1);
    expect(eventIds(calls[0].body)).toEqual(ids);

    // A worker that died while holding the row: the lease is past, so the next
    // tick proceeds instead of sitting out the whole TTL. The row is newer than
    // the cursor the winning tick just committed.
    const afterTakeover = await seedRow({ ageSeconds: 60 });
    await prisma.securityAuditWebhookState.update({
      where: { id: securityAuditWebhookStateId },
      data: { lockOwner: 'dead-worker', lockUntil: new Date(now.getTime() - 60_000) },
    });
    const takeover = await deliveryWith(exportConfig(), post).runTick(now);
    expect(takeover).toEqual({ status: 'sent', events: 1 });
    expect(calls).toHaveLength(2);
    expect(eventIds(calls[1].body)).toEqual([afterTakeover]);
  });

  it('keeps the cursor on a timeout and moves it after the endpoint recovers', async () => {
    const ids = [await seedRow(), await seedRow()];
    const timeout = await deliveryWith(exportConfig(), failingPoster('TIMEOUT')).runTick(now);
    expect(timeout).toEqual({ status: 'failed', code: 'TIMEOUT', dropped: 0 });

    const failedState = await readState();
    // Nothing was delivered, so the cursor did not reach a row (it may hold the
    // epoch marker, which is older than every event).
    expect(failedState.cursorId ?? '').toBe('');
    expect([...ids]).not.toContain(failedState.cursorId ?? '');
    expect(failedState.failedTotal).toBe(1n);
    expect(failedState.pendingSince).not.toBeNull();
    expect(failedState.lastErrorCode).toBe('TIMEOUT');
    expect(failedState.lockOwner).toBeNull();

    const dns = await deliveryWith(exportConfig(), failingPoster('DNS_FAILED')).runTick(now);
    expect(dns).toEqual({ status: 'failed', code: 'DNS_FAILED', dropped: 0 });

    const { post, calls } = capturingPoster();
    const recovered = await deliveryWith(exportConfig(), post).runTick(now);
    expect(recovered).toEqual({ status: 'sent', events: 2 });
    expect(eventIds(calls[0].body)).toEqual(ids);
    const state = await readState();
    expect(state.lastErrorCode).toBeNull();
    expect(state.pendingSince).toBeNull();
    expect(state.cursorId).toBe(ids[1]);
  });

  it('quarantines the give-up range, then replays it after recovery', async () => {
    const ids = [await seedRow(), await seedRow()];
    await prisma.securityAuditWebhookState.update({
      where: { id: securityAuditWebhookStateId },
      data: { pendingSince: new Date(now.getTime() - 25 * 60 * 60 * 1000) },
    });

    const giveUp = await deliveryWith(exportConfig(), failingPoster('HTTP_503')).runTick(now);
    expect(giveUp).toEqual({ status: 'failed', code: 'HTTP_503', dropped: 2 });

    const range = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { firstEventId: ids[0] },
    });
    expect(range).toMatchObject({ state: 'PENDING', eventCount: 2, reason: 'GIVE_UP', lastErrorCode: 'HTTP_503' });
    expect((await readState()).droppedTotal).toBe(2n);

    // The receiver is back: the healthy tick replays the range it skipped.
    const { post, calls } = capturingPoster();
    const replay = await deliveryWith(exportConfig(), post).runTick(now);
    expect(replay.status).toBe('sent');
    const replayed = await prisma.securityAuditWebhookDeadLetter.findUniqueOrThrow({
      where: { id: range.id },
    });
    expect(replayed).toMatchObject({ state: 'REPLAYED', replayedEvents: 2, missingEvents: 0 });
    expect(calls.flatMap((call) => eventIds(call.body))).toEqual(expect.arrayContaining(ids));
  });

  it('refuses a poison row and an oversized row, and keeps exporting around them', async () => {
    const healthy = await seedRow({ ageSeconds: 900 });
    const poison = await seedRow({ action: 'auth.w347_unknown', ageSeconds: 800 });
    const oversized = await seedRow({
      ageSeconds: 700,
      metadata: { reason: 'x'.repeat(9_000) },
    });
    const last = await seedRow({ ageSeconds: 600 });
    const { post, calls } = capturingPoster();

    const result = await deliveryWith(exportConfig(), post).runTick(now);

    expect(result).toEqual({ status: 'sent', events: 2 });
    expect(calls.flatMap((call) => eventIds(call.body))).toEqual([healthy, last]);

    const refusedPoison = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { firstEventId: poison },
    });
    expect(refusedPoison).toMatchObject({
      state: 'PENDING',
      reason: securityAuditWebhookPayloadQuarantineReason,
      lastErrorCode: 'PAYLOAD_SCHEMA_UNKNOWN',
      eventCount: 1,
    });
    const refusedOversized = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { firstEventId: oversized },
    });
    expect(refusedOversized).toMatchObject({
      reason: securityAuditWebhookPayloadQuarantineReason,
      lastErrorCode: 'PAYLOAD_TOO_LARGE',
    });

    const state = await readState();
    expect(state).toMatchObject({ droppedTotal: 2n, quarantinedTotal: 2n, failedTotal: 0n });
    expect(state.cursorId).toBe(last);
  });

  it('sends a batch the receiver can verify with the key the batch names', async () => {
    const id = await seedRow();
    const captured: AuditWebhookRequestInput[] = [];
    const post = createAuditWebhookPoster({
      resolve: async () => [{ address: '93.184.216.34', family: 4 as const }],
      request: async (input) => {
        captured.push(input);
        return { status: 204 };
      },
    });

    const result = await deliveryWith(exportConfig(), post).runTick(now);
    expect(result).toEqual({ status: 'sent', events: 1 });

    const request = captured[0];
    const timestamp = Number(request.headers['x-helpdesk-timestamp']);
    expect(timestamp).toBe(Math.floor(now.getTime() / 1000));
    // Exactly the receiver's check: HMAC-SHA256 over `timestamp.body` with the
    // key whose id the header carries.
    expect(request.headers['x-helpdesk-key-id']).toBe(keyA);
    expect(request.headers['x-helpdesk-signature']).toBe(
      `sha256=${signAuditWebhookBody(secretA, timestamp, request.body)}`,
    );
    expect(eventIds(request.body)).toEqual([id]);
  });

  it('falls back to the previous key once when the receiver rejects the new one', async () => {
    const id = await seedRow();
    const calls: Call[] = [];
    const post = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(
      async (input) => {
        calls.push({ secret: input.secret, body: input.body });
        return input.secret === secretB
          ? { ok: false as const, code: 'HTTP_401' }
          : { ok: true as const };
      },
    );

    const result = await deliveryWith(
      exportConfig({ secret: secretB, previousSecret: secretA }),
      post,
    ).runTick(now);

    expect(result).toEqual({ status: 'sent', events: 1 });
    expect(calls.map((call) => call.secret)).toEqual([secretB, secretA]);
    // The retry re-sends the same ids: the body is byte-identical, only the key
    // differs.
    expect(eventIds(calls[0].body)).toEqual([id]);
    expect(eventIds(calls[1].body)).toEqual([id]);

    const state = await readState();
    expect(state).toMatchObject({ activeKeyId: keyB, keyRotationsTotal: 2n, failedTotal: 0n, sentTotal: 1n });
    const rotation = await prisma.auditLog.findFirstOrThrow({
      where: { action: auditLogActions.securityAuditWebhookKeyRotated, entityId: keyB },
    });
    expect(rotation.metadata).toMatchObject({ previousKeyId: keyA, graceKeyPresent: true });
  });

  it('pays a crash between "accepted" and "cursor written" with a duplicate, never a loss', async () => {
    const id = await seedRow();
    const { post, calls } = capturingPoster();

    const crashed = await deliveryWith(exportConfig(), post, {
      commitState: async () => false,
    }).runTick(now);
    expect(crashed).toEqual({ status: 'conflict' });
    expect((await readState()).cursorId).toBeNull();
    expect(eventIds(calls[0].body)).toEqual([id]);

    // The next tick re-reads the row and sends it again; the receiver dedupes on
    // `event.id`, so this is at-least-once, not a lost event.
    const retried = await deliveryWith(exportConfig(), post).runTick(now);
    expect(retried).toEqual({ status: 'sent', events: 1 });
    expect(calls.map((call) => eventIds(call.body))).toEqual([[id], [id]]);
    expect((await readState()).cursorId).toBe(id);
  });
});
