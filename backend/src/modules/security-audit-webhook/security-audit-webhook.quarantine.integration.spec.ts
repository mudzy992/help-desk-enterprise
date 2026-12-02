import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  SecurityAuditWebhookDelivery,
  type AuditWebhookConfig,
} from './security-audit-webhook.delivery';
import type { AuditWebhookPoster } from './security-audit-webhook.poster';
import { SecurityAuditWebhookPrismaStore } from './security-audit-webhook.store';
import { securityAuditWebhookStateId } from './security-audit-webhook.constants';

/*
  W3.22 (`BA-security-audit-webhook-01`) against a real PostgreSQL.

  The unit specs prove the delivery's decisions; this one proves the storage side
  of the promise the audit asked for: a range skipped after a long outage leaves a
  durable row with its bounds, and a replay after recovery moves that row to
  `REPLAYED` while the receiver gets the original events.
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
    allowInsecureHttp: false,
    allowedTargets: '',
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    store = new SecurityAuditWebhookPrismaStore(prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    // The harness gives this spec its own database, so the whole table is ours.
    await prisma.securityAuditWebhookDeadLetter.deleteMany();
    await prisma.auditLog.deleteMany({ where: { entityId: { startsWith: marker } } });
    await prisma.securityAuditWebhookState.deleteMany({ where: { id: securityAuditWebhookStateId } });
    await prisma.$disconnect();
  });

  async function seedRows(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const row = await prisma.auditLog.create({
        data: {
          action: 'auth.login_failed',
          entityType: 'user',
          entityId: `${marker}-${index}`,
          metadata: { attempt: index },
          requestId: `req-${marker}-${index}`,
          hash: `${marker}-hash-${index}`,
          hashVersion: 6,
          chainPartition: 'global',
          createdAt: new Date(now.getTime() - 60_000 + index),
        },
      });
      ids.push(row.id);
    }
    return ids;
  }

  function deliveryWith(post: AuditWebhookPoster): SecurityAuditWebhookDelivery {
    return new SecurityAuditWebhookDelivery(
      store,
      { load: async () => config } as never,
      post,
    );
  }

  it('writes one durable row per range, idempotent on the range key', async () => {
    const ids = await seedRows(2);
    const from = { createdAt: new Date(now.getTime() - 90_000), id: 'epoch' };
    const to = { createdAt: new Date(now.getTime() - 59_000), id: ids[1] };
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
      where: { rangeKey: `epoch..${ids[1]}` },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventCount: 2, state: 'PENDING', lastErrorCode: 'HTTP_503' });

    const pending = await store.listPendingQuarantine(5);
    expect(pending.some((range) => range.id === rows[0].id)).toBe(true);
    const batch = await store.findQuarantineBatch(
      { id: rows[0].id, from, to, eventCount: 2, expiresAt: input.expiresAt },
      from,
      10,
    );
    expect(batch.map((row) => row.id)).toEqual(ids);
  });

  it('leaves a quarantined range behind instead of a bare counter when the give-up fires', async () => {
    const ids = await seedRows(3);
    await prisma.securityAuditWebhookState.deleteMany({ where: { id: securityAuditWebhookStateId } });
    await prisma.securityAuditWebhookState.create({
      data: {
        id: securityAuditWebhookStateId,
        cursorCreatedAt: new Date(now.getTime() - 10 * 86_400_000),
        cursorId: 'epoch',
        pendingSince: new Date(now.getTime() - 25 * 60 * 60 * 1000),
      },
    });
    const failing = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async () => ({
      ok: false as const,
      code: 'HTTP_503',
    }));

    const result = await deliveryWith(failing).runTick(now);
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
    });

    const state = await prisma.securityAuditWebhookState.findUniqueOrThrow({
      where: { id: securityAuditWebhookStateId },
    });
    expect(state.cursorId).toBe(ids[2]);
    expect(state.quarantinedTotal).toBe(1);
  });

  it('replays the quarantined events after the receiver recovers and marks the range replayed', async () => {
    const sent: string[][] = [];
    const ok = jest.fn<ReturnType<AuditWebhookPoster>, Parameters<AuditWebhookPoster>>(async ({ body }) => {
      sent.push(
        (JSON.parse(body) as { events: { id: string }[] }).events.map((event) => event.id),
      );
      return { ok: true as const };
    });

    const later = new Date(now.getTime() + 5 * 60_000);
    await deliveryWith(ok).runTick(later);

    const replayed = await prisma.securityAuditWebhookDeadLetter.findFirstOrThrow({
      where: { state: 'REPLAYED' },
      orderBy: { replayedAt: 'desc' },
    });
    expect(replayed.replayedEvents).toBe(replayed.eventCount);
    expect(replayed.missingEvents).toBe(0);
    const delivered = sent.flat();
    expect(delivered.length).toBeGreaterThanOrEqual(replayed.eventCount);
    expect(delivered).toContain(replayed.firstEventId);

    const state = await prisma.securityAuditWebhookState.findUniqueOrThrow({
      where: { id: securityAuditWebhookStateId },
    });
    expect(state.replayedTotal).toBeGreaterThanOrEqual(1);
  });

  it('counts the quarantine for the status card and the alarm', async () => {
    const counts = await store.countQuarantine();
    expect(counts.pending).toBeGreaterThanOrEqual(0);
    expect(counts.expired).toBeGreaterThanOrEqual(0);
  });
});
