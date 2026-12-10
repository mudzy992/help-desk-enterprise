/**
 * Paket 2.6 (§14): retention against a real PostgreSQL. Runs only when
 * PRIVACY_IT_DATABASE_URL points at a migrated, disposable database:
 *   PRIVACY_IT_DATABASE_URL=postgresql://postgres@127.0.0.1:54329/hd npx jest retention.integration
 */
import { mkdtempSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../generated/prisma/client';
import { appendAuditLog } from '../../audit-log/append-audit-log';
import {
  auditLogActions,
  auditLogEntityTypes,
  defaultAuditHashAlgorithm,
} from '../../audit-log/audit-log.constants';
import { verifyAuditLogChain, compareAuditLogChainOrder } from '../../audit-log/verify-audit-log-chain';
import { DiskTicketAttachmentStorage } from '../../tickets/attachments/disk-ticket-attachment-storage';
import type { PrivacyConfiguration } from '../privacy-configuration.loader';
import { retentionRedactionMarker } from './retention-markers';
import { RetentionService } from './retention.service';
import { RetentionQueueService } from './retention-queue.service';
import { TransactionalOutboxService } from '../../../common/outbox/transactional-outbox.service';
import { PrivacyIntentService } from '../outbox/privacy-intent.service';
import { AttachmentDeletionReconciler } from '../../tickets/attachments/attachment-deletion-reconciler.service';
import { LegalHoldService } from '../legal-hold/legal-hold.service';
import { emailDeliveryStatuses } from '../../notifications/email/email-template.constants';
import { deleteChangeLogRows } from '../../../modules/change-log/delete-change-log-rows';
import {
  buildSealedChangeLogDiff,
  sealedChangeLogReasons,
} from '../../change-log/sealed-change-log-diff';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const day = 86_400_000;

/**
 * W3.14 (`BA-privacy-03`): the retention lock is a tokenized lease, so the fake
 * needs the same three calls: `SET … NX`, compare-and-pexpire, compare-and-delete.
 * A one-argument `set` still seeds a foreign holder, which is how the
 * "already running" case is expressed.
 */
function fakeRedis() {
  const entries = new Map<string, { token: string; expiresAt: number }>();
  return {
    set: jest.fn(async (key: string, value = '1', _mode?: 'PX', ttlMs?: number, condition?: 'NX') => {
      const current = entries.get(key);
      const alive = current !== undefined && current.expiresAt > Date.now();
      if (condition === 'NX' && alive) return null;
      entries.set(key, { token: String(value), expiresAt: Date.now() + (ttlMs ?? 24 * 60 * 60_000) });
      return 'OK';
    }),
    del: jest.fn(async (key: string) => (entries.delete(key) ? 1 : 0)),
    eval: jest.fn(async (script: string, _numberOfKeys: number, key: string, ...args: unknown[]) => {
      const entry = entries.get(key);
      const alive = entry !== undefined && entry.expiresAt > Date.now();
      if (!alive || entry.token !== String(args[0])) return 0;
      if (script.includes('PEXPIRE')) {
        entry.expiresAt = Date.now() + Number(args[1]);
        return 1;
      }
      entries.delete(key);
      return 1;
    }),
    holder: (key: string) => {
      const entry = entries.get(key);
      return entry !== undefined && entry.expiresAt > Date.now() ? entry.token : null;
    },
  };
}

describeIfDatabase('retention (integration)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let uploadRoot: string;
  const now = new Date();
  const old = new Date(now.getTime() - 400 * day);
  const configuration = (overrides: Partial<PrivacyConfiguration['retentionDays']> = {}) =>
    ({
      enabled: true,
      runAtLocalTime: '02:30',
      maxMinutesPerNight: 30,
      timeZone: 'Europe/Sarajevo',
      retentionDays: {
        attachments: 90,
        ticketContent: 180,
        // Explicit, like the loader always is: a missing period is off (the
        // service no longer treats `undefined` as enabled).
        problemContent: 180,
        audit: 365,
        sessions: 90,
        emailDeliveries: 180,
        requestRegister: 365,
        statusIncidents: 0,
        assetTransfers: 0,
        changeContent: 0,
        knowledgeContent: 0,
        configContent: 0,
        ...overrides,
      },
    }) as unknown as PrivacyConfiguration;

  const ids: Record<string, string> = {};

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    uploadRoot = mkdtempSync(path.join(tmpdir(), 'retention-it-'));
    const unit = await prisma.organizationalUnit.create({
      data: { name: 'U', type: 'DIRECTORATE', distinguishedName: `OU=U${Date.now()}`, ouPath: `/u${Date.now()}` },
    });
    const category = await prisma.serviceCategory.create({ data: { name: 'C', slug: `c${Date.now()}` } });
    const service = await prisma.service.create({ data: { name: 'S', slug: `s${Date.now()}`, categoryId: category.id } });
    const form = await prisma.formVersion.create({ data: { serviceId: service.id, version: 1, schema: {} } });
    const requester = await prisma.user.create({ data: { email: `r${Date.now()}@x.ba`, displayName: 'Ana Anić' } });
    const heldRequester = await prisma.user.create({
      data: { email: `h${Date.now()}@x.ba`, displayName: 'Held', legalHoldAt: now, legalHoldReason: 'Sudski spor' },
    });
    const ticket = (n: string, over: Record<string, unknown>) =>
      prisma.ticket.create({
        data: {
          ticketNumber: `${n}-${Date.now()}`,
          title: `Ana Anić ${n}`,
          description: 'Lični opis',
          formData: { phone: '061' },
          priority: 'LOW',
          impact: 'LOW',
          urgency: 'LOW',
          originUnitId: unit.id,
          serviceId: service.id,
          formVersionId: form.id,
          requesterId: requester.id,
          status: 'CLOSED',
          closedAt: old,
          ...over,
        },
      });
    const due = await ticket('DUE', {});
    const recent = await ticket('RECENT', { closedAt: new Date(now.getTime() - 10 * day) });
    const open = await ticket('OPEN', { status: 'IN_PROGRESS', closedAt: null });
    const held = await ticket('HELD', { legalHoldAt: now, legalHoldReason: 'Spor' });
    const heldByRequester = await ticket('HELDREQ', { requesterId: heldRequester.id });
    Object.assign(ids, {
      due: due.id,
      recent: recent.id,
      open: open.id,
      held: held.id,
      heldByRequester: heldByRequester.id,
      heldRequester: heldRequester.id,
    });
    for (const t of [due, recent, open, held, heldByRequester]) {
      const message = await prisma.ticketMessage.create({
        data: { ticketId: t.id, type: 'USER_REPLY', body: 'Pozdrav, Ana', authorUserId: requester.id },
      });
      const storagePath = `tickets/${t.id}/f.txt`;
      mkdirSync(path.join(uploadRoot, 'tickets', t.id), { recursive: true });
      writeFileSync(path.join(uploadRoot, storagePath), 'x'.repeat(100));
      await prisma.ticketAttachment.create({
        data: {
          ticketId: t.id,
          messageId: message.id,
          storagePath,
          originalName: 'f.txt',
          mimeType: 'text/plain',
          extension: 'txt',
          sizeBytes: 100,
          classification: 'INTERNAL',
          uploadedByUserId: requester.id,
        },
      });
    }
    await prisma.ticketCsat.create({ data: { ticketId: due.id, rating: 5, comment: 'Ana je super', submittedByUserId: requester.id } });
    // Sessions: ended long ago, still active, recently revoked.
    await prisma.userSession.createMany({
      data: [
        { userId: requester.id, provider: 'local', expiresAt: old, createdAt: old, ipAddress: '10.0.0.1' },
        { userId: requester.id, provider: 'local', expiresAt: new Date(now.getTime() + day) },
        { userId: requester.id, provider: 'local', expiresAt: new Date(now.getTime() + day), revokedAt: new Date(now.getTime() - day) },
      ],
    });
    // Audit chain of 8 rows; the first 5 are backdated beyond the 365-day period.
    for (let index = 0; index < 8; index += 1) {
      await prisma.$transaction((tx) =>
        appendAuditLog(tx as never, {
          action: auditLogActions.privacyRetentionRun,
          entityType: auditLogEntityTypes.retentionRun,
          entityId: `e${index}`,
          metadata: { index },
          actorUserId: null,
        }),
      );
    }
    const chain = (await prisma.auditLog.findMany()).sort(compareAuditLogChainOrder);
    for (const [index, row] of chain.slice(0, 5).entries()) {
      await prisma.auditLog.update({ where: { id: row.id }, data: { createdAt: new Date(old.getTime() + index * 1000) } });
    }
    ids.requester = requester.id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  function service(config: PrivacyConfiguration) {
    return new RetentionService(
      prisma as never,
      { load: async () => config } as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      fakeRedis() as never,
    );
  }

  const deadline = () => new Date(Date.now() + 60_000);

  it('keeps a manual request durable and visible until a worker takes it (W3.52)', async () => {
    const config = configuration();
    const queue = new RetentionQueueService(
      prisma as never,
      { load: async () => config } as never,
      new PrivacyIntentService(new TransactionalOutboxService(prisma as never)),
    );
    const requested = await queue.enqueue('sessions', 'DRY_RUN', { principal: { subjectId: ids.requester } });
    expect(requested.status).toBe('QUEUED');

    // The request exists as a row, an operator can see it, and the intent is in
    // the outbox in the same transaction - no queue call was needed to get here.
    const visible = (await service(config).listRuns({ category: 'sessions' })).items;
    expect(visible.find((run) => run.id === requested.runId)).toMatchObject({ status: 'QUEUED' });
    const intent = await prisma.outboxMessage.findFirst({
      where: { topic: 'privacy.retention.run', dedupeKey: `retention:${requested.runId}` },
      select: { payload: true, status: true },
    });
    expect(intent).not.toBeNull();

    // A second click while the first is still queued reuses the same row.
    const again = await queue.enqueue('sessions', 'DRY_RUN', { principal: { subjectId: ids.requester } });
    expect(again.runId).toBe(requested.runId);

    // The delivered job runs that row, not a copy of it.
    const ran = await service(config).runCategory({
      category: 'sessions',
      mode: 'DRY_RUN',
      triggeredByUserId: ids.requester,
      deadline: deadline(),
      runId: requested.runId,
    });
    expect(ran).toMatchObject({ id: requested.runId, status: 'COMPLETED' });
    const redelivered = await service(config).runCategory({
      category: 'sessions',
      mode: 'DRY_RUN',
      triggeredByUserId: ids.requester,
      deadline: deadline(),
      runId: requested.runId,
    });
    expect(redelivered.id).toBe(requested.runId);
  });

  it('rolls the audit append back with its failed business transaction', async () => {
    const entityId = `atomic-${Date.now()}`;
    await expect(prisma.$transaction(async (transaction) => {
      await appendAuditLog(transaction as never, {
        action: auditLogActions.privacyRetentionRun,
        entityType: auditLogEntityTypes.retentionRun,
        entityId,
        metadata: { phase: 'before-business-failure' },
        actorUserId: null,
      });
      throw new Error('simulated business failure');
    })).rejects.toThrow('simulated business failure');
    await expect(prisma.auditLog.count({ where: { entityId } })).resolves.toBe(0);
  });

  it('skips content categories without a dry run', async () => {
    const run = await service(configuration()).runCategory({
      category: 'ticketContent',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    expect(run.status).toBe('SKIPPED');
    expect(run.error).toBe('dry_run_required');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ids.due } })).contentRedactedAt).toBeNull();
  });

  it('treats a category missing from a partial configuration as disabled', async () => {
    // BA-changes-17: a configuration written before a category existed must
    // never authorise its execution - `undefined <= 0` is false in JavaScript.
    const { changeContent: omitted, ...retentionDays } = configuration().retentionDays;
    expect(omitted).toBe(0);
    await expect(
      service({ ...configuration(), retentionDays } as PrivacyConfiguration).runCategory({
        category: 'changeContent',
        mode: 'EXECUTE',
        triggeredByUserId: null,
        deadline: deadline(),
      }),
    ).rejects.toMatchObject({ code: 'RETENTION_DISABLED' });
  });

  it('dry run count equals the executed count, only for due, unheld, closed tickets', async () => {
    const svc = service(configuration());
    const dry = await svc.runCategory({ category: 'ticketContent', mode: 'DRY_RUN', triggeredByUserId: ids.requester, deadline: deadline() });
    expect(dry.status).toBe('COMPLETED');
    const executed = await svc.runCategory({ category: 'ticketContent', mode: 'EXECUTE', triggeredByUserId: null, deadline: deadline() });
    expect(executed.status).toBe('COMPLETED');
    expect(executed.itemCount).toBe(dry.itemCount);
    expect(executed.itemCount).toBe(1);
    const due = await prisma.ticket.findUniqueOrThrow({ where: { id: ids.due }, include: { messages: true, csat: true } });
    expect(due.title).toBe(retentionRedactionMarker);
    expect(due.description).toBe(retentionRedactionMarker);
    expect(due.formData).toBeNull();
    expect(due.contentRedactedAt).not.toBeNull();
    expect(due.messages.every((message) => message.body === retentionRedactionMarker && message.redactedAt !== null)).toBe(true);
    expect(due.csat?.rating).toBe(5);
    expect(due.csat?.comment).toBeNull();
    expect(due.status).toBe('CLOSED');
    for (const key of ['recent', 'open', 'held', 'heldByRequester']) {
      const untouched = await prisma.ticket.findUniqueOrThrow({ where: { id: ids[key] } });
      expect(untouched.contentRedactedAt).toBeNull();
      expect(untouched.description).toBe('Lični opis');
    }
    // Idempotent: nothing left, and the earlier execution authorises the next nights.
    const again = await svc.runCategory({ category: 'ticketContent', mode: 'EXECUTE', triggeredByUserId: null, deadline: deadline() });
    expect(again.status).toBe('COMPLETED');
    expect(again.itemCount).toBe(0);
  });

  it('removes attachment files and rows of due tickets only', async () => {
    const svc = service(configuration());
    const dry = await svc.runCategory({ category: 'attachments', mode: 'DRY_RUN', triggeredByUserId: ids.requester, deadline: deadline() });
    const executed = await svc.runCategory({ category: 'attachments', mode: 'EXECUTE', triggeredByUserId: null, deadline: deadline() });
    expect(dry.itemCount).toBe(1);
    expect(dry.bytesFreed).toBe(100);
    expect(executed.itemCount).toBe(1);
    expect(executed.bytesFreed).toBe(100);
    expect(executed.refsCount).toBe(1);
    // W3.48 (`BA-privacy-05`): the run deletes the rows and leaves one manifest row
    // per blob in the same transaction; the blob itself is the reconciler's job, so
    // a failed unlink can no longer hide as "purged".
    expect(existsSync(path.join(uploadRoot, 'tickets', ids.due, 'f.txt'))).toBe(true);
    expect(existsSync(path.join(uploadRoot, 'tickets', ids.held, 'f.txt'))).toBe(true);
    const queued = await prisma.storageWriteIntent.count({
      where: { namespace: 'ticket.attachment.delete', stagingKey: `tickets/${ids.due}/f.txt` },
    });
    expect(queued).toBe(1);
    const reconciler = new AttachmentDeletionReconciler(prisma as never, new DiskTicketAttachmentStorage(uploadRoot));
    while (await reconciler.reconcileOne()) {
      // drains the attachment manifest
    }
    expect(existsSync(path.join(uploadRoot, 'tickets', ids.due, 'f.txt'))).toBe(false);
    expect(existsSync(path.join(uploadRoot, 'tickets', ids.held, 'f.txt'))).toBe(true);
    expect(await prisma.ticketAttachment.count({ where: { ticketId: ids.due } })).toBe(0);
    expect(await prisma.ticketAttachment.count({ where: { ticketId: ids.held } })).toBe(1);
    const csv = await svc.runRefsCsv(executed.id);
    expect(csv.body.split('\n')[1]).toMatch(/^DUE-/);
  });

  it('retains transfer skeletons, redacts only terminal unheld records and purges signed binaries', async () => {
    const stamp = Date.now();
    const sequence = stamp % 1_000_000_000;
    const transferIds: Record<string, string> = {};
    const snapshot = {
      version: 1,
      locale: 'bs',
      number: `TR-${stamp}`,
      scenario: 'WAREHOUSE_TO_USER',
      issuedAt: old.toISOString(),
      timeZone: 'Europe/Sarajevo',
      place: 'Sarajevo',
      from: { userId: ids.requester, name: 'Ana Anić', title: '', unit: 'IT', email: 'ana@example.com' },
      to: { userId: null, name: 'Skladište', title: '', unit: '', email: '' },
      signatory: { userId: null, name: 'Potpisnik', title: '', unit: '', email: '' },
      issuedBy: { userId: null, name: 'Administrator', title: '', unit: '', email: '' },
      note: 'Razlog Ana Anić',
      items: [{
        assetId: 'old-asset-id',
        name: 'Laptop za Anu',
        assetTag: 'INV-1',
        serialNumber: 'SN-1',
        type: 'Laptop',
        manufacturer: 'Dell',
        model: 'XPS',
        location: 'IT',
        note: 'Ana Anić',
      }],
    };
    async function createTransfer(
      key: string,
      values: {
        readonly status: 'SIGNED' | 'CANCELLED' | 'ISSUED';
        readonly signedAt?: Date | null;
        readonly cancelledAt?: Date | null;
        readonly partyUserId?: string | null;
        readonly file?: boolean;
      },
    ) {
      const id = `retention-${key}-${stamp}`;
      const storagePath = values.file ? `assets/transfers/${id}/signed.pdf` : null;
      if (storagePath !== null) {
        mkdirSync(path.dirname(path.join(uploadRoot, storagePath)), { recursive: true });
        writeFileSync(path.join(uploadRoot, storagePath), 'signed transfer binary');
      }
      const transfer = await prisma.assetTransfer.create({
        data: {
          number: `TR-${stamp}-${key}`,
          year: 2026,
          month: 10,
          sequence: sequence + Object.keys(transferIds).length,
          scenario: 'WAREHOUSE_TO_USER',
          status: values.status,
          fromUserId: values.partyUserId === undefined ? ids.requester : values.partyUserId,
          toLabel: 'Skladište',
          signatoryUserId: ids.requester,
          issuedByUserId: ids.requester,
          signedByUserId: ids.requester,
          cancelledByUserId: ids.requester,
          fromLabel: 'Ana Anić',
          note: 'Razlog Ana Anić',
          cancelReason: values.status === 'CANCELLED' ? 'Otkazala Ana Anić' : null,
          snapshot: { ...snapshot, number: `TR-${stamp}-${key}` },
          issuedAt: old,
          signedAt: values.signedAt === undefined ? (values.status === 'SIGNED' ? old : null) : values.signedAt,
          cancelledAt: values.cancelledAt === undefined ? (values.status === 'CANCELLED' ? old : null) : values.cancelledAt,
          signedStoragePath: storagePath,
          signedFileName: storagePath === null ? null : 'signed.pdf',
          signedMimeType: storagePath === null ? null : 'application/pdf',
          signedSizeBytes: storagePath === null ? null : Buffer.byteLength('signed transfer binary'),
          items: { create: [{ position: 1, assetId: null }] },
        },
      });
      transferIds[key] = transfer.id;
      return { ...transfer, storagePath };
    }

    const dueSigned = await createTransfer('due-signed', { status: 'SIGNED', file: true });
    const dueCancelled = await createTransfer('due-cancelled', { status: 'CANCELLED' });
    const held = await createTransfer('held', {
      status: 'SIGNED',
      partyUserId: ids.heldRequester,
      signedAt: old,
    });
    const recent = await createTransfer('recent', {
      status: 'SIGNED',
      signedAt: new Date(now.getTime() - 10 * day),
    });
    const issued = await createTransfer('issued', { status: 'ISSUED' });
    const svc = service(configuration({ assetTransfers: 30 }));
    const dry = await svc.runCategory({
      category: 'assetTransfers',
      mode: 'DRY_RUN',
      triggeredByUserId: ids.requester,
      deadline: deadline(),
    });
    expect(dry.status).toBe('COMPLETED');
    expect(dry.itemCount).toBe(2);
    expect(dry.bytesFreed).toBe(Buffer.byteLength('signed transfer binary'));

    const executed = await svc.runCategory({
      category: 'assetTransfers',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    expect(executed.status).toBe('COMPLETED');
    expect(executed.itemCount).toBe(dry.itemCount);
    expect(existsSync(path.join(uploadRoot, dueSigned.storagePath!))).toBe(false);

    const redacted = await prisma.assetTransfer.findUniqueOrThrow({
      where: { id: dueSigned.id },
      include: { items: true },
    });
    expect(redacted).toMatchObject({
      number: dueSigned.number,
      status: 'SIGNED',
      retentionRedactedAt: expect.any(Date),
      fromUserId: null,
      signatoryUserId: null,
      issuedByUserId: null,
      signedByUserId: null,
      cancelledByUserId: null,
      fromLabel: null,
      note: null,
      signedStoragePath: null,
      signedFileName: null,
      signedMimeType: null,
      signedSizeBytes: null,
    });
    expect(redacted.snapshot).toMatchObject({
      number: dueSigned.number,
      note: '[redacted]',
      from: { userId: null, name: '[redacted]', email: '' },
      items: [],
    });
    expect(redacted.items).toHaveLength(1);
    expect(redacted.items[0].assetId).toBeNull();

    const cancelled = await prisma.assetTransfer.findUniqueOrThrow({ where: { id: dueCancelled.id } });
    expect(cancelled.retentionRedactedAt).not.toBeNull();
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.cancelReason).toBeNull();
    for (const untouched of [held, recent, issued]) {
      const row = await prisma.assetTransfer.findUniqueOrThrow({ where: { id: untouched.id } });
      expect(row.retentionRedactedAt).toBeNull();
      expect(row.fromUserId).not.toBeNull();
    }
  });

  it('retries durable signed-file purges even when asset-transfer retention is disabled', async () => {
    const stamp = Date.now();
    const id = `pending-purge-${stamp}`;
    const storagePath = `assets/transfers/${id}/signed.pdf`;
    mkdirSync(path.dirname(path.join(uploadRoot, storagePath)), { recursive: true });
    writeFileSync(path.join(uploadRoot, storagePath), 'queued signed copy');
    const transfer = await prisma.assetTransfer.create({
      data: {
        number: `PENDING-${stamp}`,
        year: 2026,
        month: 10,
        sequence: stamp % 1_000_000_000,
        scenario: 'WAREHOUSE_TO_USER',
        status: 'SIGNED',
        issuedAt: old,
        signedAt: old,
        signedStoragePath: storagePath,
        signedFileName: 'signed.pdf',
        signedMimeType: 'application/pdf',
        signedSizeBytes: Buffer.byteLength('queued signed copy'),
        signedFilePurgeRequestedAt: now,
        snapshot: { number: `PENDING-${stamp}`, from: {}, to: {}, items: [] },
      },
    });

    const result = await service(configuration({ assetTransfers: 0 })).retryPendingAssetTransferFilePurges();

    expect(result).toMatchObject({ attempted: 1, purged: 1, failures: 0, remaining: 0 });
    expect(existsSync(path.join(uploadRoot, storagePath))).toBe(false);
    const row = await prisma.assetTransfer.findUniqueOrThrow({ where: { id: transfer.id } });
    expect(row).toMatchObject({
      signedFilePurgeRequestedAt: expect.any(Date),
      signedStoragePath: null,
      signedFileName: null,
      signedMimeType: null,
      signedSizeBytes: null,
    });
  });

  it('deletes only ended sessions older than the period', async () => {
    const run = await service(configuration()).runCategory({
      category: 'sessions',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    expect(run.itemCount).toBe(1);
    expect(await prisma.userSession.count({ where: { userId: ids.requester } })).toBe(2);
  });

  it('deletes expired email recipient and status data while retaining aggregate-only run evidence', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const staleSpecs = [
      {
        label: 'sent',
        status: emailDeliveryStatuses.sent,
        toAddress: `retention-sent-${stamp}@example.invalid`,
      },
      {
        label: 'unknown',
        status: emailDeliveryStatuses.unknown,
        toAddress: `retention-unknown-${stamp}@example.invalid`,
      },
      {
        label: 'claimed',
        status: emailDeliveryStatuses.claimed,
        toAddress: `retention-claimed-${stamp}@example.invalid`,
      },
    ] as const;
    const staleAddresses = staleSpecs.map(({ toAddress }) => toAddress);
    const staleDeliveries = await Promise.all(
      staleSpecs.map(({ label, status, toAddress }) =>
        prisma.notificationEmailDelivery.create({
          data: {
            userId: ids.requester,
            dedupeKey: `retention-${label}-${stamp}`,
            toAddress,
            templateKey: 'ticket.created',
            status,
            createdAt: old,
          },
        }),
      ),
    );
    const recentAddress = `retention-recent-${stamp}@example.invalid`;
    const recentDelivery = await prisma.notificationEmailDelivery.create({
      data: {
        userId: ids.requester,
        dedupeKey: `retention-recent-${stamp}`,
        toAddress: recentAddress,
        templateKey: 'ticket.created',
        status: emailDeliveryStatuses.sent,
        createdAt: new Date(now.getTime() - 10 * day),
      },
    });
    const cutoff = new Date(now.getTime() - 180 * day);
    const dueBefore = await prisma.notificationEmailDelivery.count({ where: { createdAt: { lt: cutoff } } });
    const svc = service(configuration({ emailDeliveries: 180 }));
    const dryRun = await svc.runCategory({
      category: 'emailDeliveries',
      mode: 'DRY_RUN',
      triggeredByUserId: null,
      deadline: deadline(),
      now,
    });
    expect(dryRun.status).toBe('COMPLETED');
    expect(dryRun.itemCount).toBe(dueBefore);

    const executed = await svc.runCategory({
      category: 'emailDeliveries',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
      now,
    });
    expect(executed.status).toBe('COMPLETED');
    expect(executed.configDays).toBe(180);
    expect(executed.itemCount).toBe(dueBefore);
    for (const delivery of staleDeliveries) {
      await expect(prisma.notificationEmailDelivery.findUnique({ where: { id: delivery.id } })).resolves.toBeNull();
    }
    await expect(
      prisma.notificationEmailDelivery.findUniqueOrThrow({ where: { id: recentDelivery.id } }),
    ).resolves.toMatchObject({ toAddress: recentAddress, status: emailDeliveryStatuses.sent });

    const runEvidence = await prisma.retentionRun.findUniqueOrThrow({
      where: { id: executed.id },
      select: {
        category: true,
        mode: true,
        status: true,
        configDays: true,
        itemCount: true,
        oldestAt: true,
        newestAt: true,
        refs: true,
        refsTruncated: true,
      },
    });
    expect(runEvidence).toMatchObject({
      category: 'emailDeliveries',
      mode: 'EXECUTE',
      status: 'COMPLETED',
      configDays: 180,
      itemCount: dueBefore,
      refs: [],
      refsTruncated: false,
    });
    const auditEntry = await prisma.auditLog.findFirstOrThrow({
      where: { action: auditLogActions.privacyRetentionRun, entityId: executed.id },
      select: { metadata: true },
    });
    expect(auditEntry.metadata).toMatchObject({
      category: 'emailDeliveries',
      mode: 'EXECUTE',
      status: 'COMPLETED',
      configDays: 180,
      items: dueBefore,
    });
    const aggregateEvidence = JSON.stringify({ dryRun, executed, runEvidence, auditMetadata: auditEntry.metadata });
    for (const address of [...staleAddresses, recentAddress]) {
      expect(aggregateEvidence).not.toContain(address);
    }
    for (const deliveryStatus of Object.values(emailDeliveryStatuses)) {
      expect(aggregateEvidence).not.toContain(deliveryStatus);
    }
  });

  it('purges old audit rows behind a checkpoint and the chain still verifies', async () => {
    const svc = service(configuration());
    await svc.runCategory({ category: 'audit', mode: 'DRY_RUN', triggeredByUserId: ids.requester, deadline: deadline() });
    const run = await svc.runCategory({ category: 'audit', mode: 'EXECUTE', triggeredByUserId: null, deadline: deadline() });
    expect(run.itemCount).toBe(5);
    const checkpoint = await prisma.auditChainCheckpoint.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    expect(checkpoint.purgedCount).toBe(5);
    const records = (await prisma.auditLog.findMany()).map((row) => ({ ...row, metadata: row.metadata as never }));
    const result = verifyAuditLogChain({
      records: records as never,
      hashAlgorithm: defaultAuditHashAlgorithm,
      start: checkpoint,
    });
    expect(result.valid).toBe(true);
    // 3 remaining test rows + retention run audits + the purge entry.
    expect(result.checkedCount).toBe(await prisma.auditLog.count());
    expect(await prisma.auditLog.count({ where: {
      action: auditLogActions.privacyRetentionRun,
      entityId: { startsWith: 'e' },
    } })).toBe(3);
    expect(await prisma.auditLog.count({ where: { action: 'audit.retention.purged' } })).toBe(1);
  });

  it('preserves deleted actor/OU identity and verifies a per-row SHA rotation', async () => {
    const stamp = Date.now();
    const actor = await prisma.user.create({
      data: { email: `audit-rotation-${stamp}@example.invalid`, displayName: 'Audit rotation actor' },
    });
    const unit = await prisma.organizationalUnit.create({
      data: { name: 'Audit rotation OU', type: 'DIRECTORATE', distinguishedName: `OU=AUDIT-${stamp}`, ouPath: `/audit-${stamp}` },
    });
    for (const hashAlgorithm of ['sha256', 'sha512'] as const) {
      await prisma.$transaction((transaction) => appendAuditLog(transaction as never, {
        action: auditLogActions.privacyRetentionRun,
        entityType: auditLogEntityTypes.retentionRun,
        entityId: `rotation-${hashAlgorithm}-${stamp}`,
        metadata: { hashAlgorithm },
        actorUserId: actor.id,
        organizationalUnitId: unit.id,
        hashAlgorithm,
      }));
    }
    await prisma.user.delete({ where: { id: actor.id } });
    await prisma.organizationalUnit.delete({ where: { id: unit.id } });
    const rotationRows = await prisma.auditLog.findMany({
      where: { entityId: { startsWith: 'rotation-' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(rotationRows.map((row) => [row.actorUserId, row.organizationalUnitId, row.hashAlgorithm])).toEqual([
      [actor.id, unit.id, 'sha256'],
      [actor.id, unit.id, 'sha512'],
    ]);
    const checkpoint = await prisma.auditChainCheckpoint.findFirst({ orderBy: { createdAt: 'desc' } });
    const records = (await prisma.auditLog.findMany()).map((row) => ({ ...row, metadata: row.metadata as never }));
    expect(verifyAuditLogChain({ records: records as never, hashAlgorithm: 'sha256', start: checkpoint }).valid).toBe(true);
  });

  it('refuses a disabled category and a parallel run', async () => {
    await expect(
      service(configuration({ attachments: 0 })).runCategory({
        category: 'attachments',
        mode: 'DRY_RUN',
        triggeredByUserId: null,
        deadline: deadline(),
      }),
    ).rejects.toMatchObject({ code: 'RETENTION_DISABLED' });
    const redis = fakeRedis();
    await redis.set('privacy:retention:lock:sessions');
    const svc = new RetentionService(
      prisma as never,
      { load: async () => configuration() } as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      redis as never,
    );
    await expect(
      svc.runCategory({ category: 'sessions', mode: 'EXECUTE', triggeredByUserId: null, deadline: deadline() }),
    ).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
  });

  it('legal hold: set once, clear once, audited, blocks retention of the ticket', async () => {
    const holds = new LegalHoldService(prisma as never);
    const actor = { principal: { subjectId: ids.requester }, requestId: null, sessionId: null } as never;
    await holds.set('ticket', ids.recent, 'Zahtjev suda br. 123', actor);
    await expect(holds.set('ticket', ids.recent, 'Zahtjev suda br. 123', actor)).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    expect((await holds.list()).items.map((hold) => hold.id)).toEqual(
      expect.arrayContaining([ids.recent, ids.held]),
    );
    await holds.clear('ticket', ids.recent, 'Postupak okončan', actor);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ids.recent } })).legalHoldAt).toBeNull();
    expect(await prisma.auditLog.count({ where: { entityId: ids.recent, action: { startsWith: 'privacy.legal_hold' } } })).toBe(2);
    await expect(holds.set('user', 'missing', 'Razlog razlog', actor)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('W3.54: legal holds page across both tables without repeating or skipping a row', async () => {
    // Two of them are set in `beforeAll`: a held ticket and a held user. They live
    // in different tables, which is exactly the case a per-table `take` used to cut.
    const holds = new LegalHoldService(prisma as never);
    const expectIds = new Set([ids.held, ids.heldRequester]);
    const first = await holds.list({ limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.total).toBeGreaterThanOrEqual(2);
    expect(first.nextCursor).not.toBeNull();
    const seen = [...first.items];
    let cursor = first.nextCursor;
    for (let guard = 0; cursor !== null && guard < 20; guard += 1) {
      const next = await holds.list({ limit: 1, cursor });
      seen.push(...next.items);
      cursor = next.nextCursor;
    }
    const seenIds = seen.map((hold) => hold.id);
    // No duplicates across pages, and both tables are reachable.
    expect(new Set(seenIds).size).toBe(seenIds.length);
    for (const id of expectIds) expect(seenIds).toContain(id);
    // Newest first: `heldAt desc`, then `ticket` before `user`.
    const timestamps = seen.map((hold) => Date.parse(hold.heldAt));
    expect([...timestamps].sort((left, right) => right - left)).toEqual(timestamps);
    await expect(holds.list({ cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('redacts archived articles, their comments, views, change log and inbox copies (W7.87)', async () => {
    const unit = await prisma.organizationalUnit.findFirstOrThrow();
    const serviceRow = await prisma.service.findFirstOrThrow();
    const stamp = Date.now();
    const dueArticle = await prisma.knowledgeArticle.create({
      data: {
        slug: `due-${stamp}`,
        title: 'VPN za Amra Petrović',
        body: 'Pošaljite upit na amra.petrovic@example.ba.',
        status: 'ARCHIVED',
        archivedAt: old,
        serviceId: serviceRow.id,
        organizationalUnitId: unit.id,
        sourceTicketId: ids.due,
        sourceMessageId: 'm1',
        viewCount: 12,
        ratingCount: 1,
        ratingSum: 5,
      },
    });
    const recentArticle = await prisma.knowledgeArticle.create({
      data: {
        slug: `recent-${stamp}`,
        title: 'Nedavno arhivirano',
        body: 'Još nije za retenciju.',
        status: 'ARCHIVED',
        archivedAt: new Date(now.getTime() - 10 * day),
        serviceId: serviceRow.id,
        organizationalUnitId: unit.id,
      },
    });
    const heldOwner = await prisma.user.create({
      data: {
        email: `held-owner-${stamp}@x.ba`,
        displayName: 'Held Owner',
        legalHoldAt: now,
        legalHoldReason: 'Spor',
      },
    });
    const heldArticle = await prisma.knowledgeArticle.create({
      data: {
        slug: `held-${stamp}`,
        title: 'Pod blokadom',
        body: 'Ostaje.',
        status: 'ARCHIVED',
        archivedAt: old,
        serviceId: serviceRow.id,
        organizationalUnitId: unit.id,
        ownerUserId: heldOwner.id,
      },
    });
    await prisma.knowledgeFeedback.create({
      data: { articleId: dueArticle.id, userId: ids.requester, isHelpful: false, rating: 2, comment: 'Nedostaje primjer.' },
    });
    await prisma.knowledgeArticleView.createMany({
      data: [
        { articleId: dueArticle.id, day: old, views: 4, uniqueViewers: 2 },
        { articleId: dueArticle.id, day: new Date(now.getTime() - 2 * day), views: 3, uniqueViewers: 1 },
      ],
    });
    await prisma.changeLog.create({
      data: {
        entityType: 'knowledge_article',
        entityId: dueArticle.id,
        reason: 'Ažuriranje članka',
        diff: { before: { title: 'VPN za Amra Petrović' }, after: { title: 'VPN' } },
      },
    });
    const notification = await prisma.notification.create({
      data: {
        userId: ids.requester,
        type: 'knowledge.review.due',
        title: 'knowledge.review.due',
        body: 'Amra Petrović, pregledajte članak.',
        dedupeKey: `kb-review-${stamp}`,
        payload: { articleId: dueArticle.id, articleSlug: dueArticle.slug, ticketId: null },
      },
    });

    const svc = service(configuration({ knowledgeContent: 180 }));
    const dry = await svc.runCategory({
      category: 'knowledgeContent',
      mode: 'DRY_RUN',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    // Only the old, unheld archive: the recent one and the held owner stay.
    expect(dry.itemCount).toBe(1);
    expect((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: dueArticle.id } })).title).toBe(
      'VPN za Amra Petrović',
    );

    const executed = await svc.runCategory({
      category: 'knowledgeContent',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    expect(executed.status).toBe('COMPLETED');
    expect(executed.itemCount).toBe(dry.itemCount);

    const redacted = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: dueArticle.id } });
    expect(redacted.title).toBe(retentionRedactionMarker);
    expect(redacted.body).toBe(retentionRedactionMarker);
    expect(redacted.sourceTicketId).toBeNull();
    expect(redacted.sourceMessageId).toBeNull();
    // Skeleton stays: the slug (deep links), status, counters, placement.
    expect(redacted.slug).toBe(dueArticle.slug);
    expect(redacted.status).toBe('ARCHIVED');
    expect(redacted.viewCount).toBe(12);
    expect(redacted.ratingCount).toBe(1);
    expect(redacted.ratingSum).toBe(5);
    expect(redacted.organizationalUnitId).toBe(unit.id);

    const feedback = await prisma.knowledgeFeedback.findUniqueOrThrow({
      where: { articleId_userId: { articleId: dueArticle.id, userId: ids.requester } },
    });
    expect(feedback.comment).toBeNull();
    expect(feedback.rating).toBe(2);

    // The aggregate is kept, the old per-day rows are gone, the recent one stays.
    expect(
      await prisma.knowledgeArticleView.count({ where: { articleId: dueArticle.id } }),
    ).toBe(1);
    expect(
      await prisma.knowledgeArticleView.findFirstOrThrow({ where: { articleId: dueArticle.id } }),
    ).toMatchObject({ views: 3, uniqueViewers: 1 });

    const log = await prisma.changeLog.findFirstOrThrow({ where: { entityId: dueArticle.id } });
    expect(log.reason).toBe(retentionRedactionMarker);
    // W3.76 (`BA-clog-12`): the content is replaced by a **versioned** sealed
    // payload, and the trigger marks the row in the same statement. `{ redacted }`
    // was a shape no version promised, so the reader could only call it unreadable.
    expect(log.diff).toEqual(buildSealedChangeLogDiff(sealedChangeLogReasons.retention));
    expect(log.sealedAt).toBeInstanceOf(Date);

    const copy = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(copy.body).toBeNull();
    // The payload keeps the pointer, so the deep link still works.
    expect(copy.payload).toMatchObject({ articleId: dueArticle.id });

    // The recent archive and the held owner's article are untouched.
    expect((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: recentArticle.id } })).title).toBe(
      'Nedavno arhivirano',
    );
    expect((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: heldArticle.id } })).title).toBe(
      'Pod blokadom',
    );

    // Idempotent: nothing left below the cutoff.
    const second = await svc.runCategory({
      category: 'knowledgeContent',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    expect(second.itemCount).toBe(0);
  });

  it('redacts the change-log trail of a deleted article and leaves a live one alone (W7.88)', async () => {
    const unit = await prisma.organizationalUnit.findFirstOrThrow();
    const serviceRow = await prisma.service.findFirstOrThrow();
    const stamp = Date.now();
    const liveArticle = await prisma.knowledgeArticle.create({
      data: {
        slug: `live-${stamp}`,
        title: 'Živ članak',
        body: 'Još u upotrebi.',
        status: 'PUBLISHED',
        publishedAt: new Date(now.getTime() - 10 * day),
        serviceId: serviceRow.id,
        organizationalUnitId: unit.id,
      },
    });
    const goneId = `deleted-${stamp}`;
    const orphan = await prisma.changeLog.create({
      data: {
        entityType: 'knowledge_article',
        entityId: goneId,
        reason: 'Brisanje članka VPN za Amru',
        diff: { before: { title: 'VPN za Amra Petrović' } },
        createdAt: old,
      },
    });
    const liveLog = await prisma.changeLog.create({
      data: {
        entityType: 'knowledge_article',
        entityId: liveArticle.id,
        reason: 'Ažuriranje živog članka',
        diff: { before: { title: 'Živ članak' } },
        createdAt: old,
      },
    });

    const svc = service(configuration({ knowledgeContent: 180 }));
    const dry = await svc.runCategory({
      category: 'knowledgeContent',
      mode: 'DRY_RUN',
      triggeredByUserId: null,
      deadline: deadline(),
    });
    // The orphan replica is part of the category's work: the operator's number counts it.
    expect(dry.itemCount).toBeGreaterThanOrEqual(1);
    expect((await prisma.changeLog.findUniqueOrThrow({ where: { id: orphan.id } })).reason).not.toBe(
      retentionRedactionMarker,
    );

    await svc.runCategory({
      category: 'knowledgeContent',
      mode: 'EXECUTE',
      triggeredByUserId: null,
      deadline: deadline(),
    });

    const redacted = await prisma.changeLog.findUniqueOrThrow({ where: { id: orphan.id } });
    expect(redacted.reason).toBe(retentionRedactionMarker);
    expect(redacted.diff).toEqual(buildSealedChangeLogDiff(sealedChangeLogReasons.retention));
    expect(redacted.sealedAt).toBeInstanceOf(Date);
    // The article still exists, so its history is not an orphan: it keeps its trail
    // (the article itself is PUBLISHED, so the article half does not touch it either).
    expect((await prisma.changeLog.findUniqueOrThrow({ where: { id: liveLog.id } })).reason).toBe(
      'Ažuriranje živog članka',
    );

    await deleteChangeLogRows(prisma, { where: { id: { in: [orphan.id, liveLog.id] } } });
    await prisma.knowledgeArticle.delete({ where: { id: liveArticle.id } });
  });

  it('fences a retention run on the lease token: a stale owner cannot write the outcome', async () => {
    // W3.14 (`BA-privacy-03`): the run row carries the token that owns it. The
    // lease expiry is what makes this reachable — the old worker is still alive and
    // still holds a `RUNNING` row, while the category already belongs to a new one.
    const run = await prisma.retentionRun.create({
      data: {
        category: 'sessions',
        mode: 'EXECUTE',
        status: 'RUNNING',
        configDays: 90,
        startedAt: new Date(),
        leaseToken: 'owner-A',
      },
    });

    const stale = await prisma.retentionRun.updateMany({
      where: { id: run.id, leaseToken: 'owner-B' },
      data: { status: 'COMPLETED', itemCount: 999, finishedAt: new Date() },
    });
    expect(stale.count).toBe(0);
    const untouched = await prisma.retentionRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(untouched).toMatchObject({ status: 'RUNNING', itemCount: 0, leaseToken: 'owner-A' });

    const owner = await prisma.retentionRun.updateMany({
      where: { id: run.id, leaseToken: 'owner-A' },
      data: { status: 'COMPLETED', finishedAt: new Date() },
    });
    expect(owner.count).toBe(1);
    await prisma.retentionRun.delete({ where: { id: run.id } });
  });

  it('nightly sweep runs once per night inside the window, in order', async () => {
    const redis = fakeRedis();
    const svc = new RetentionService(
      prisma as never,
      { load: async () => configuration() } as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      redis as never,
    );
    // 02:45 Sarajevo in winter = 01:45 UTC; 12:00 UTC is outside the window.
    expect(await svc.sweepNightly(new Date('2026-12-01T12:00:00Z'))).toEqual([]);
    const runs = await svc.sweepNightly(new Date('2026-12-01T01:45:00Z'));
    expect(runs.map((run) => run.category)).toEqual([
      'sessions',
      'emailDeliveries',
      'requestRegister',
      'attachments',
      'ticketContent',
      'problemContent',
      'audit',
    ]);
    expect(await svc.sweepNightly(new Date('2026-12-01T02:00:00Z'))).toEqual([]);
  });
});
