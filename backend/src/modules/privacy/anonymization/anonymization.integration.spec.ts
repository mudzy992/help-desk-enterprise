/**
 * Paket 2.6 (§14): anonymization against a real PostgreSQL. Runs only when
 * PRIVACY_IT_DATABASE_URL points at a migrated, disposable database.
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../generated/prisma/client';
import { appendAuditLog } from '../../audit-log/append-audit-log';
import { auditLogActions, auditLogEntityTypes, defaultAuditHashAlgorithm } from '../../audit-log/audit-log.constants';
import { redactAuditForSubject } from './audit-redaction';
import { compareAuditLogChainOrder, verifyAuditLogChain } from '../../audit-log/verify-audit-log-chain';
import { InboundRawStore } from '../../inbound-email/inbound-raw-store';
import { PrivacyDeletionReconciler } from '../deletion/privacy-deletion-reconciler.service';
import { DiskTicketAttachmentStorage } from '../../tickets/attachments/disk-ticket-attachment-storage';
import { AnonymizationService } from './anonymization.service';
import { loadReturningAnonymizedCheck } from './returning-anonymized';
import { ErasureLedger } from './erasure-ledger';
import { runPrivacyReplay } from '../../../cli/privacy-replay';
import {
  auditChainHeadsDigest,
  verifyAuditRedactionEpochs,
} from '../../audit-log/audit-chain-epoch';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

/**
 * W3.78 (`BA-clog-14`): a change log row carries a `BigInt` sequence, which
 * `JSON.stringify` refuses. What these assertions care about is the content a
 * person could be named in, so the helper serialises exactly that.
 */
function serializeChangeLogContent(row: {
  readonly reason?: unknown;
  readonly diff?: unknown;
  readonly actorLabel?: unknown;
  readonly actorSubject?: unknown;
  readonly actorType?: unknown;
}): string {
  return JSON.stringify({
    reason: row.reason,
    diff: row.diff,
    actorLabel: row.actorLabel,
    actorSubject: row.actorSubject,
    actorType: row.actorType,
  });
}
const day = 86_400_000;

describeIfDatabase('anonymization (integration)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: AnonymizationService;
  let uploadRoot: string;
  let rawRoot: string;
  let ledger: ErasureLedger;
  const stamp = Date.now();
  const email = `amra.hodzic.${stamp}@example.com`;
  const rawKey = `2026-01/raw${stamp}.eml.gz`;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    process.env.PRIVACY_TOMBSTONE_KEY = 'integration-tombstone-key-0123456789';
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    uploadRoot = mkdtempSync(path.join(tmpdir(), 'anon-it-'));
    rawRoot = path.join(uploadRoot, 'inbound-raw');
    const loader = { load: async () => ({ enabled: true, candidateAfterDays: 180, requireSecondApprover: false, deleteOwnAttachmentsDefault: false }) };
    service = new AnonymizationService(
      prisma as never,
      loader as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      (ledger = new ErasureLedger(path.join(uploadRoot, 'privacy-ledger', 'erasures.jsonl'))),
    );

    const unit = await prisma.organizationalUnit.create({
      data: { name: 'U', type: 'DIRECTORATE', distinguishedName: `OU=A${stamp}`, ouPath: `/a${stamp}` },
    });
    const category = await prisma.serviceCategory.create({ data: { name: 'C', slug: `ac${stamp}` } });
    const svc = await prisma.service.create({ data: { name: 'S', slug: `as${stamp}`, categoryId: category.id } });
    const form = await prisma.formVersion.create({ data: { serviceId: svc.id, version: 1, schema: {} } });
    const admin = await prisma.user.create({ data: { email: `admin${stamp}@x.ba`, displayName: 'Admin Adminić' } });
    const agent = await prisma.user.create({ data: { email: `agent${stamp}@x.ba`, displayName: 'Edin Agent' } });
    const subject = await prisma.user.create({
      data: {
        email,
        displayName: 'Amra Hodžić',
        isActive: false,
        directoryObjectGuid: `guid-${stamp}`,
        directoryDeactivatedAt: new Date(Date.now() - 200 * day),
        distinguishedName: `CN=Amra Hodžić,OU=A${stamp}`,
        department: 'IT',
        managerUserId: agent.id,
      },
    });
    await prisma.user.update({ where: { id: agent.id }, data: { managerUserId: subject.id } });
    Object.assign(ids, { admin: admin.id, agent: agent.id, subject: subject.id });

    const ticket = (title: string, over: Record<string, unknown> = {}) =>
      prisma.ticket.create({
        data: {
          ticketNumber: `A-${title}-${stamp}`,
          title,
          description: `Prijavila Amra Hodžić (${email}), login ahodzic${stamp}.`,
          formData: { contact: 'Amra Hodžić', phone: '061 111 222' },
          priority: 'LOW',
          impact: 'LOW',
          urgency: 'LOW',
          originUnitId: unit.id,
          serviceId: svc.id,
          formVersionId: form.id,
          requesterId: subject.id,
          status: 'CLOSED',
          closedAt: new Date(Date.now() - 300 * day),
          ...over,
        },
      });
    const main = await ticket('Štampač — Amra Hodžić');
    const held = await ticket('Sudski predmet Amra Hodžić', { legalHoldAt: new Date(), legalHoldReason: 'Spor u toku' });
    ids.main = main.id;
    ids.held = held.id;
    const transferStoragePath = `assets/transfers/anon-${stamp}/signed.pdf`;
    mkdirSync(path.join(uploadRoot, 'assets/transfers/anon-' + stamp), { recursive: true });
    writeFileSync(path.join(uploadRoot, transferStoragePath), 'signed binary');
    const transfer = await prisma.assetTransfer.create({
      data: {
        number: `ANON-${stamp}`,
        year: new Date().getFullYear(),
        month: new Date().getMonth() + 1,
        sequence: 900_000_000 + (stamp % 1_000_000),
        scenario: 'WAREHOUSE_TO_USER',
        status: 'SIGNED',
        fromUserId: subject.id,
        toLabel: 'Skladište',
        signatoryUserId: subject.id,
        issuedByUserId: agent.id,
        signedByUserId: subject.id,
        fromLabel: 'Amra Hodžić',
        note: 'Za Amra Hodžić',
        signedAt: new Date(Date.now() - day),
        signedStoragePath: transferStoragePath,
        signedFileName: 'signed.pdf',
        signedMimeType: 'application/pdf',
        signedSizeBytes: Buffer.byteLength('signed binary'),
        snapshot: {
          version: 1,
          locale: 'bs',
          number: `ANON-${stamp}`,
          scenario: 'WAREHOUSE_TO_USER',
          issuedAt: new Date(Date.now() - day).toISOString(),
          timeZone: 'Europe/Sarajevo',
          place: 'Sarajevo',
          from: { userId: subject.id, name: 'Amra Hodžić', title: '', unit: 'IT', email },
          to: { userId: null, name: 'Skladište', title: '', unit: '', email: '' },
          signatory: { userId: subject.id, name: 'Amra Hodžić', title: '', unit: 'IT', email },
          issuedBy: { userId: agent.id, name: 'Edin Agent', title: '', unit: 'IT', email: agent.email },
          note: 'Za Amra Hodžić',
          items: [{ assetId: 'asset-reference', name: 'Laptop za Amru', assetTag: 'INV-1', serialNumber: 'SN-1', type: 'Laptop', manufacturer: 'Dell', model: 'XPS', location: 'IT', note: '' }],
        },
        items: { create: [{ position: 1, assetId: null }] },
      },
    });
    ids.transfer = transfer.id;
    ids.transferStoragePath = transferStoragePath;
    const agentMessage = await prisma.ticketMessage.create({
      data: { ticketId: main.id, type: 'AGENT_REPLY', body: 'Poštovana HODŽIĆ AMRA, riješeno.', authorUserId: agent.id },
    });
    ids.agentMessage = agentMessage.id;
    await prisma.ticketMessage.create({
      data: { ticketId: main.id, type: 'USER_REPLY', body: 'Hvala, Amra', authorUserId: subject.id },
    });
    await prisma.ticketParticipant.create({ data: { ticketId: main.id, userId: subject.id, role: 'FOLLOWER' } });
    await prisma.notification.create({
      data: { userId: agent.id, ticketId: main.id, type: 'TICKET_REPLY', title: 'Amra Hodžić je odgovorila', body: null, dedupeKey: `a${stamp}` },
    });
    const group = await prisma.group.create({ data: { name: `G${stamp}`, key: `g${stamp}`, organizationalUnitId: unit.id } });
    ids.group = group.id;
    await prisma.notification.create({
      data: { groupId: group.id, ticketId: main.id, type: 'TICKET_REPLY', title: 'Grupa: Amra Hodžić', body: null, dedupeKey: `g${stamp}` },
    });
    await prisma.notification.create({
      data: { userId: subject.id, ticketId: main.id, type: 'TICKET_REPLY', title: 'Novi odgovor', body: null, dedupeKey: `s${stamp}` },
    });
    await prisma.userSession.create({ data: { userId: subject.id, provider: 'local', expiresAt: new Date(Date.now() + day) } });
    await prisma.manualDirectoryUser.create({
      data: { externalId: `m${stamp}`, login: `ahodzic${stamp}`, email, displayName: 'Amra Hodžić' },
    });
    mkdirSync(path.join(rawRoot, '2026-01'), { recursive: true });
    writeFileSync(path.join(rawRoot, rawKey), `From: ${email}`);
    await prisma.inboundEmail.create({
      data: {
        mailboxKey: 'm',
        providerMessageId: `p${stamp}`,
        fromAddress: email.toUpperCase(),
        subject: 'Upit od Amra Hodžić',
        status: 'PROCESSED',
        rawStorageKey: rawKey,
      },
    });
    await prisma.$transaction((tx) =>
      appendAuditLog(tx as never, {
        action: 'user.updated',
        entityType: 'user',
        entityId: subject.id,
        metadata: { email, displayName: 'Amra Hodžić' },
        actorUserId: admin.id,
      }),
    );
    // W7.87 (BA-knowledge-base-14): the knowledge-base replicas of the person:
    // an article they own, a comment under it, the notification copy, a
    // change-log snapshot, the pointer into their ticket and an intercept row.
    const article = await prisma.knowledgeArticle.create({
      data: {
        slug: `anon-kb-${stamp}`,
        title: 'VPN za Amra Hodžić',
        body: `Uputstvo i kontakt: ${email}.`,
        status: 'PUBLISHED',
        publishedAt: new Date(Date.now() - 90 * day),
        serviceId: svc.id,
        organizationalUnitId: unit.id,
        ownerUserId: subject.id,
        reviewerUserId: agent.id,
        sourceTicketId: main.id,
      },
    });
    ids.article = article.id;
    await prisma.knowledgeFeedback.create({
      data: { articleId: article.id, userId: subject.id, isHelpful: false, rating: 2, comment: 'Nedostaje primjer.' },
    });
    const foreignFeedback = await prisma.knowledgeFeedback.create({
      data: { articleId: article.id, userId: agent.id, isHelpful: true, rating: 5, comment: 'Amra Hodžić je potvrdila da radi.' },
    });
    ids.foreignFeedback = foreignFeedback.id;
    const kbNotification = await prisma.notification.create({
      data: {
        userId: admin.id,
        type: 'knowledge.review.due',
        title: 'Pregled članka',
        body: 'Amra Hodžić, pregledajte članak.',
        dedupeKey: `kb${stamp}`,
        payload: { articleId: article.id, articleSlug: article.slug },
      },
    });
    ids.kbNotification = kbNotification.id;
    const kbLog = await prisma.changeLog.create({
      data: {
        entityType: 'knowledge_article',
        entityId: article.id,
        reason: 'Ažuriranje za Amra Hodžić',
        diff: { after: { title: 'VPN za Amra Hodžić' } },
      },
    });
    ids.kbLog = kbLog.id;
    /*
      W3.73 (`BA-clog-09`): a row this person wrote carries their name in
      `actorLabel`. It is their personal data like any other copy, so the erasure
      must replace it — while `actorSubject` stays, because "the same actor wrote
      these rows" is accountability and deleting the row would break the chain.
    */
    const actedLog = await prisma.changeLog.create({
      data: {
        entityType: 'setting',
        entityId: `anon-actor-${stamp}`,
        reason: 'Postavka promijenjena',
        diff: { after: { value: 'entra_ad' } },
        actorUserId: subject.id,
        actorType: 'user',
        actorSubject: subject.id,
        actorLabel: 'Amra Hodžić',
      },
    });
    ids.actedLog = actedLog.id;
    await prisma.knowledgeInterceptResolution.create({
      data: { userId: subject.id, serviceId: svc.id, organizationalUnitId: unit.id, primaryArticleId: article.id },
    });

    // W7.104 (BA-reports-13): a schedule the person created, a recipient row for them, and a manual run whose
    // `skipped` JSON lists them next to somebody else.
    const reportSchedule = await prisma.reportSchedule.create({
      data: {
        name: `Anon report ${stamp}`,
        frequency: 'WEEKLY',
        sendTime: '07:00',
        organizationalUnitId: unit.id,
        sections: ['kpi'],
        packKeys: [],
        nextRunAt: new Date(Date.now() + day),
        createdByUserId: subject.id,
        updatedByUserId: subject.id,
        recipients: {
          create: [{ userId: subject.id }, { userId: agent.id }],
        },
      },
    });
    ids.reportSchedule = reportSchedule.id;
    const reportRun = await prisma.reportScheduleRun.create({
      data: {
        scheduleId: reportSchedule.id,
        scheduleName: reportSchedule.name,
        organizationalUnitId: unit.id,
        trigger: 'MANUAL',
        periodStart: new Date(Date.now() - 7 * day),
        periodEnd: new Date(Date.now() - day),
        status: 'PARTIAL',
        recipientCount: 2,
        sentCount: 1,
        skipped: [
          { userId: subject.id, reason: 'inactive' },
          { userId: agent.id, reason: 'no_access' },
        ],
        triggeredByUserId: subject.id,
      },
    });
    ids.reportRun = reportRun.id;

    const erasure = await prisma.privacyErasure.create({
      data: { userId: subject.id, pseudonym: 'Bivši korisnik #AB12', status: 'QUEUED', requestedByUserId: admin.id },
    });
    ids.erasure = erasure.id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('lists the subject as a candidate and previews without writing', async () => {
    expect((await service.candidates()).items.map((c) => c.id)).toContain(ids.subject);
    const preview = await service.preview(ids.subject);
    expect(preview.ticketsInScope).toBe(2);
    expect(preview.ticketsOnLegalHold).toBe(1);
    expect(preview.textReplacements).toBeGreaterThanOrEqual(5);
    expect(preview.examples.join(' ')).not.toMatch(/Amra|Hodžić/i);
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ids.main } });
    expect(ticket.title).toContain('Amra Hodžić');
  });

  it('executes: scrubs content, deletes personal rows, pseudonymises the user', async () => {
    const result = await service.execute(ids.erasure);
    expect(result?.status).toBe('COMPLETED');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: ids.subject } });
    expect(user.displayName).toBe('Bivši korisnik #AB12');
    expect(user.email).toMatch(/@anonymized\.invalid$/);
    expect(user.anonymizedAt).not.toBeNull();
    expect([user.directoryObjectGuid, user.distinguishedName, user.department, user.managerUserId]).toEqual([null, null, null, null]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.agent } })).managerUserId).toBeNull();

    const main = await prisma.ticket.findUniqueOrThrow({ where: { id: ids.main } });
    expect(`${main.title} ${main.description} ${JSON.stringify(main.formData)}`).not.toMatch(/Amra Hodžić|ahodzic|amra\.hodzic/i);
    expect(main.description).toContain('Bivši korisnik #AB12');
    expect(main.formData).toEqual({ contact: 'Bivši korisnik #AB12', phone: '061 111 222' });
    // Legal hold: the ticket content stays untouched.
    const held = await prisma.ticket.findUniqueOrThrow({ where: { id: ids.held } });
    expect(held.title).toContain('Amra Hodžić');

    const message = await prisma.ticketMessage.findUniqueOrThrow({ where: { id: ids.agentMessage } });
    expect(message.body).toBe('Poštovana Bivši korisnik #AB12, riješeno.');
    expect(message.redactedAt).not.toBeNull();
    // A first name alone is not replaced (documented limitation).
    expect(await prisma.ticketMessage.count({ where: { ticketId: ids.main, body: 'Hvala, Amra' } })).toBe(1);

    const agentNotification = await prisma.notification.findFirstOrThrow({ where: { userId: ids.agent } });
    expect(agentNotification.title).toBe('Bivši korisnik #AB12 je odgovorila');
    expect(await prisma.notification.count({ where: { title: 'Grupa: Bivši korisnik #AB12' } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: ids.subject } })).toBe(0);
    expect(await prisma.userSession.count({ where: { userId: ids.subject } })).toBe(0);
    expect(await prisma.ticketParticipant.count({ where: { userId: ids.subject } })).toBe(0);
    expect(await prisma.manualDirectoryUser.count({ where: { email } })).toBe(0);

    // W7.104 (BA-reports-13): the run keeps its period, counters and skip reasons; the identity goes.
    const reportRunAfter = await prisma.reportScheduleRun.findUniqueOrThrow({ where: { id: ids.reportRun } });
    expect(reportRunAfter).toMatchObject({
      trigger: 'MANUAL',
      status: 'PARTIAL',
      recipientCount: 2,
      sentCount: 1,
      triggeredByUserId: null,
    });
    expect(reportRunAfter.skipped).toEqual([
      { reason: 'inactive' },
      { userId: ids.agent, reason: 'no_access' },
    ]);
    const reportScheduleAfter = await prisma.reportSchedule.findUniqueOrThrow({
      where: { id: ids.reportSchedule },
      include: { recipients: { select: { userId: true } } },
    });
    expect(reportScheduleAfter.createdByUserId).toBeNull();
    expect(reportScheduleAfter.updatedByUserId).toBeNull();
    // The schedule survives with the remaining recipient; it was not paused because it still has one.
    expect(reportScheduleAfter.enabled).toBe(true);
    expect(reportScheduleAfter.recipients.map((row) => row.userId)).toEqual([ids.agent]);

    const inbound = await prisma.inboundEmail.findFirstOrThrow({ where: { providerMessageId: `p${stamp}` } });
    expect([inbound.fromAddress, inbound.rawStorageKey]).toEqual([null, null]);
    expect(inbound.subject).toBe('Upit od Bivši korisnik #AB12');
    // W3.48 (`BA-privacy-05`): the row forgot the file and the manifest row that
    // deletes it committed together. Until the reconciler runs the file is still
    // there - unreachable through the database, but never invisibly orphaned - and
    // only the reconciler removes it and marks the intent done.
    const rawIntentWhere = { namespace_key: { namespace: 'privacy.inbound_raw.delete', key: inbound.id } };
    expect(await prisma.storageWriteIntent.findUniqueOrThrow({ where: rawIntentWhere })).toMatchObject({
      status: 'PENDING_PROMOTION',
      stagingKey: rawKey,
    });
    expect(existsSync(path.join(rawRoot, rawKey))).toBe(true);
    const reconciler = new PrivacyDeletionReconciler(
      prisma as never,
      path.join(uploadRoot, 'privacy-exports'),
      new InboundRawStore(rawRoot),
    );
    while (await reconciler.reconcileOne()) {
      // Drains the manifest of this spec only (one row per pass).
    }
    expect(existsSync(path.join(rawRoot, rawKey))).toBe(false);
    expect(await prisma.storageWriteIntent.findUniqueOrThrow({ where: rawIntentWhere })).toMatchObject({
      status: 'READY',
      attempts: 1,
    });

    const transfer = await prisma.assetTransfer.findUniqueOrThrow({ where: { id: ids.transfer }, include: { items: true } });
    expect(transfer).toMatchObject({
      number: `ANON-${stamp}`,
      status: 'SIGNED',
      fromUserId: null,
      signatoryUserId: null,
      signedByUserId: null,
      fromLabel: 'Bivši korisnik #AB12',
      signedFilePurgeRequestedAt: expect.any(Date),
      signedStoragePath: null,
      signedFileName: null,
      signedMimeType: null,
      signedSizeBytes: null,
    });
    expect(transfer.snapshot).toMatchObject({
      from: { userId: null, name: 'Bivši korisnik #AB12', email: '' },
      signatory: { userId: null, name: 'Bivši korisnik #AB12', email: '' },
      note: 'Za Bivši korisnik #AB12',
    });
    expect(JSON.stringify(transfer.snapshot)).not.toMatch(/amra|hodžić|hodzic/i);
    expect(transfer.items).toHaveLength(1);
    expect(existsSync(path.join(uploadRoot, ids.transferStoragePath))).toBe(false);

    // W7.87 (BA-knowledge-base-14): the knowledge article keeps its skeleton and
    // loses the text, the replicas and the pointers; the intercept history goes.
    const kb = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: ids.article } });
    expect(kb.title).not.toMatch(/Amra|Hodžić/i);
    expect(kb.body).not.toMatch(/amra\.hodzic|Amra|Hodžić/i);
    expect(kb.slug).toBe(`anon-kb-${stamp}`);
    expect(kb.ownerUserId).toBe(ids.subject);
    const ownFeedback = await prisma.knowledgeFeedback.findUniqueOrThrow({
      where: { articleId_userId: { articleId: ids.article, userId: ids.subject } },
    });
    expect(ownFeedback.comment).toBeNull();
    expect(ownFeedback.rating).toBe(2);
    const foreignComment = await prisma.knowledgeFeedback.findUniqueOrThrow({ where: { id: ids.foreignFeedback } });
    expect(foreignComment.comment).not.toMatch(/Amra|Hodžić/i);
    expect(foreignComment.rating).toBe(5);
    const kbCopy = await prisma.notification.findUniqueOrThrow({ where: { id: ids.kbNotification } });
    expect(JSON.stringify({ title: kbCopy.title, body: kbCopy.body, payload: kbCopy.payload })).not.toMatch(/Amra|Hodžić/i);
    const kbHistory = await prisma.changeLog.findUniqueOrThrow({ where: { id: ids.kbLog } });
    /*
      W3.78 (`BA-clog-14`): the row now carries `sequence` as a `BigInt`, which
      `JSON.stringify` refuses. The assertion is about the content anyway — the
      fields below are the ones a person could be named in.
    */
    expect(serializeChangeLogContent(kbHistory)).not.toMatch(/Amra|Hodžić/i);
    const actedHistory = await prisma.changeLog.findUniqueOrThrow({ where: { id: ids.actedLog } });
    // The name is gone, the actor is not: the subject still identifies the same row author.
    expect(actedHistory.actorLabel).toBe('[erased]');
    expect(actedHistory.actorSubject).toBe(ids.subject);
    expect(serializeChangeLogContent(actedHistory)).not.toMatch(/Amra|Hodžić/i);
    expect(await prisma.knowledgeInterceptResolution.count({ where: { userId: ids.subject } })).toBe(0);

    const erasure = await prisma.privacyErasure.findUniqueOrThrow({ where: { id: ids.erasure } });
    expect(erasure.tombstones).toHaveLength(2);
    expect(erasure.report).toMatchObject({
      assetTransfers: 1,
      assetTransferFilesQueued: 1,
    });
    expect((erasure.report as Record<string, unknown>).knowledgeArticles).toBeGreaterThanOrEqual(1);
    expect((erasure.report as Record<string, unknown>).knowledgeFeedbacks).toBe(2);
    expect((erasure.report as Record<string, unknown>).knowledgeSourceLinks).toBe(1);
    expect((erasure.report as Record<string, unknown>).knowledgeIntercepts).toBe(1);
    expect((erasure.report as Record<string, unknown>).assetTransferTextReplacements).toBeGreaterThan(0);
    expect(JSON.stringify(erasure)).not.toMatch(/amra|hodžić|hodzic/i);
  });

  it('redacts audit metadata and the chain still verifies', async () => {
    const rows = await prisma.auditLog.findMany({ where: { entityId: ids.subject } });
    expect(JSON.stringify(rows.map((row) => row.metadata))).not.toMatch(/amra|hodžić|hodzic/i);
    expect(rows.some((row) => row.redactedAt !== null)).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'audit.redacted', entityId: ids.erasure } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'privacy.subject.anonymized', entityId: ids.subject } })).toBe(1);
    const records = (await prisma.auditLog.findMany()).sort(compareAuditLogChainOrder);
    const result = verifyAuditLogChain({ records: records as never, hashAlgorithm: defaultAuditHashAlgorithm });
    expect(result.valid).toBe(true);
    expect(result.checkedCount).toBe(records.length);

    /*
      W3.15 (`BA-privacy-04`): the rewrite the chain just verified is a *recorded*
      one. Every redacted row is covered by the epoch — the manifest is a table, so
      completeness does not depend on how many rows a metadata field could hold.
    */
    const epoch = await prisma.auditChainEpoch.findFirstOrThrow({
      orderBy: { sequence: 'desc' },
      include: { entries: { select: { rowId: true, ordinal: true } } },
    });
    expect(epoch.erasureId).toBe(ids.erasure);
    expect(epoch.kind).toBe('REDACTION');
    expect(epoch.entries).toHaveLength(epoch.redactedCount);
    expect(epoch.entries.map((entry) => entry.ordinal).sort((left, right) => left - right)).toEqual(
      [...Array(epoch.redactedCount).keys()],
    );
    const redactedIds = (await prisma.auditLog.findMany({
      where: { redactedAt: { not: null } },
      select: { id: true },
    })).map((row) => row.id);
    const covered = new Set(epoch.entries.map((entry) => entry.rowId));
    expect(redactedIds.length).toBeGreaterThan(0);
    expect(redactedIds.every((id) => covered.has(id))).toBe(true);
    // Heads are signed, and the marker names exactly that digest.
    expect(epoch.preHeadsDigest).toBe(auditChainHeadsDigest(epoch.preHeads as Record<string, string>));
    expect(epoch.postHeadsDigest).toBe(auditChainHeadsDigest(epoch.postHeads as Record<string, string>));
    const marker = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'audit.redacted', entityId: ids.erasure },
    });
    expect(marker.metadata).toMatchObject({
      epochId: epoch.id,
      epochSequence: epoch.sequence,
      postHeadsDigest: epoch.postHeadsDigest,
    });
    // The verifier the API exposes agrees; CI has no WORM sink, hence anchoring off.
    expect(await verifyAuditRedactionEpochs(prisma as never, { anchorEnabled: false })).toMatchObject({ ok: true });
  });

  it('rolls every metadata update and summary event back on a mid-batch failure', async () => {
    const marker = `rollback-${stamp}@example.invalid`;
    const subjectId = `rollback-subject-${stamp}`;
    const erasureId = `rollback-erasure-${stamp}`;
    for (const index of [1, 2]) {
      await prisma.$transaction((transaction) => appendAuditLog(transaction as never, {
        action: auditLogActions.privacyRetentionRun,
        entityType: auditLogEntityTypes.retentionRun,
        entityId: subjectId,
        metadata: { marker, index },
        actorUserId: null,
      }));
    }
    let calls = 0;
    const scrubber = {
      scrub: (text: string) => ({ text, count: 0 }),
      scrubJson: (_value: unknown) => {
        calls += 1;
        if (calls === 2) throw new Error('simulated mid-batch failure');
        return { value: { redacted: true }, count: 1 };
      },
    };
    await expect(redactAuditForSubject(prisma as never, {
      userId: subjectId,
      email: marker,
      ticketIds: [],
      scrubber: scrubber as never,
      erasureId,
      actorUserId: null,
    })).rejects.toThrow('simulated mid-batch failure');
    const rows = await prisma.auditLog.findMany({ where: { entityId: subjectId } });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.redactedAt === null && JSON.stringify(row.metadata).includes(marker))).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: auditLogActions.auditRedacted, entityId: erasureId } })).toBe(0);
    // W3.15: the epoch rolls back with the rewrite — a crash cannot leave evidence
    // claiming a redaction that never committed.
    expect(await prisma.auditChainEpoch.count({ where: { erasureId } })).toBe(0);
    const chain = (await prisma.auditLog.findMany()).sort(compareAuditLogChainOrder);
    expect(verifyAuditLogChain({ records: chain as never, hashAlgorithm: defaultAuditHashAlgorithm }).valid).toBe(true);
  });

  it('waits for a running redaction instead of appending into a chain being rewritten', async () => {
    // W3.15 (`BA-privacy-04`) race: the redaction holds the maintenance lock
    // exclusive, appends take it shared. An append that slipped in the middle would
    // be re-linked by the rewrite it never saw, or keep a `previousHash` that no
    // longer exists.
    const marker = `race-${stamp}@example.invalid`;
    const subjectId = `race-subject-${stamp}`;
    const erasureId = `race-erasure-${stamp}`;
    for (const index of [1, 2, 3]) {
      await prisma.$transaction((transaction) => appendAuditLog(transaction as never, {
        action: auditLogActions.privacyRetentionRun,
        entityType: auditLogEntityTypes.retentionRun,
        entityId: subjectId,
        metadata: { marker, index },
        actorUserId: null,
      }));
    }
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let paused = false;
    // Pause the redaction on its first row update: by then it already holds the
    // exclusive maintenance lock, which is exactly the window an append must not
    // enter.
    const pausedClient = prisma.$extends({
      query: {
        auditLog: {
          async update({ args, query }: { args: unknown; query: (args: unknown) => Promise<unknown> }) {
            if (!paused) {
              paused = true;
              await gate;
            }
            return query(args);
          },
        },
      },
    });
    const scrubber = {
      scrub: (text: string) => ({ text, count: 0 }),
      scrubJson: (value: unknown) => ({ value, count: 1 }),
    };
    const redaction = redactAuditForSubject(pausedClient as never, {
      userId: subjectId,
      email: marker,
      ticketIds: [],
      scrubber: scrubber as never,
      erasureId,
      actorUserId: null,
    });
    for (let waited = 0; waited < 200 && !paused; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(paused).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    let appended = false;
    const append = prisma.$transaction((transaction) => appendAuditLog(transaction as never, {
      action: auditLogActions.privacyRetentionRun,
      entityType: auditLogEntityTypes.retentionRun,
      entityId: `${subjectId}-late`,
      metadata: { marker: `${marker}-late`, index: 9 },
      actorUserId: null,
    })).then(() => { appended = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(appended).toBe(false);
    release();
    await Promise.all([redaction, append]);
    expect(appended).toBe(true);
    const chain = (await prisma.auditLog.findMany()).sort(compareAuditLogChainOrder);
    expect(verifyAuditLogChain({ records: chain as never, hashAlgorithm: defaultAuditHashAlgorithm }).valid).toBe(true);
    expect(await verifyAuditRedactionEpochs(prisma as never, { anchorEnabled: false })).toMatchObject({ ok: true });
  });

  it('is idempotent and recognises a returning person', async () => {
    expect(await service.execute(ids.erasure)).toBeNull();
    await prisma.privacyErasure.update({ where: { id: ids.erasure }, data: { status: 'QUEUED' } });
    const again = await service.execute(ids.erasure);
    expect(again?.status).toBe('COMPLETED');
    const check = await loadReturningAnonymizedCheck(prisma as never);
    expect(check({ email: email.toUpperCase() })).toBe(true);
    expect(check({ guid: `guid-${stamp}` })).toBe(true);
    expect(check({ email: 'someone@else.ba' })).toBe(false);
  });

  it('refuses when a blocker appears before execution', async () => {
    const other = await prisma.user.create({ data: { email: `active${stamp}@x.ba`, displayName: 'Aktivan Korisnik' } });
    const erasure = await prisma.privacyErasure.create({
      data: { userId: other.id, pseudonym: 'Bivši korisnik #CD34', status: 'QUEUED', requestedByUserId: ids.admin },
    });
    const result = await service.execute(erasure.id);
    expect(result?.status).toBe('FAILED');
    expect(result?.error).toContain('blocked:active');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).displayName).toBe('Aktivan Korisnik');
  });

  it('writes the ledger and replays an anonymization lost in a database restore (§12)', async () => {
    const { entries } = await ledger.read();
    const entry = entries.find((item) => item.userId === ids.subject)!;
    expect(entry).toMatchObject({ erasureId: ids.erasure, pseudonym: 'Bivši korisnik #AB12' });
    expect(entry.tombstones).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toMatch(/amra|hodžić|hodzic/i);

    // "Restore" a backup taken before the erasure: the person is back, the erasure row is gone.
    await prisma.privacyErasure.delete({ where: { id: ids.erasure } });
    await prisma.user.update({
      where: { id: ids.subject },
      data: { displayName: 'Amra Hodžić', email, anonymizedAt: null },
    });
    await prisma.ticket.update({ where: { id: ids.main }, data: { title: 'Restored Amra Hodžić' } });
    const role = await prisma.role.create({
      data: { key: `privacy-replay-${stamp}`, name: 'Privacy replay role' },
    });
    await prisma.userRole.create({
      data: {
        userId: ids.subject,
        roleId: role.id,
        organizationalUnitId: null,
        serviceId: null,
      },
    });
    await prisma.groupMember.create({ data: { userId: ids.subject, groupId: ids.group! } });

    const lines: string[] = [];
    expect(await runPrivacyReplay(prisma, ledger, { apply: false, exportLedger: false }, (l) => lines.push(l))).toBe(0);
    expect(lines).toContain(`replay erasure=${ids.erasure} user=${ids.subject}`);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.subject } })).anonymizedAt).toBeNull();

    const notifyUserChanged = jest.fn(async (userId: string, authzVersion: number | null) => {
      const [userAtNotification, roleAssignments, groupAssignments, committedErasure] = await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { id: userId } }),
        prisma.userRole.count({ where: { userId } }),
        prisma.groupMember.count({ where: { userId } }),
        prisma.privacyErasure.findUniqueOrThrow({ where: { id: ids.erasure } }),
      ]);
      expect(userAtNotification.authzVersion).toBe(authzVersion);
      expect(userAtNotification.anonymizedAt).not.toBeNull();
      expect(roleAssignments).toBe(0);
      expect(groupAssignments).toBe(0);
      expect(committedErasure.status).toBe('COMPLETED');
    });
    expect(await runPrivacyReplay(
      prisma,
      ledger,
      {
        apply: true,
        exportLedger: false,
        principalContextInvalidator: { notifyUserChanged },
      },
      (l) => lines.push(l),
    )).toBe(0);
    expect(notifyUserChanged).toHaveBeenCalledTimes(1);
    expect(notifyUserChanged).toHaveBeenCalledWith(ids.subject, expect.any(Number));
    const user = await prisma.user.findUniqueOrThrow({ where: { id: ids.subject } });
    expect([user.displayName, user.anonymizedAt !== null]).toEqual(['Bivši korisnik #AB12', true]);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ids.main } })).title).toBe('Restored Bivši korisnik #AB12');
    expect((await prisma.privacyErasure.findUniqueOrThrow({ where: { id: ids.erasure } })).status).toBe('COMPLETED');

    // Second run: nothing left; export-ledger finds nothing missing.
    lines.length = 0;
    expect(await runPrivacyReplay(prisma, ledger, { apply: true, exportLedger: false }, (l) => lines.push(l))).toBe(0);
    expect(lines).toContain('to_replay=0');
    expect(await runPrivacyReplay(prisma, ledger, { apply: false, exportLedger: true }, (l) => lines.push(l))).toBe(0);
    expect(lines).toContain('export_ledger dry_run_add=0; no entries appended (add --apply after operator approval)');
  });

  /*
    W3.13 (`BA-privacy-02`): a run that dies between phases is neither `FAILED`
    (which claims nothing was erased about a person whose sessions and texts are
    already gone) nor silently restarted from scratch. The manifest says which
    phases hold, and the worker continues at the open one.
  */
  const crashSubject = async (suffix: string) => {
    const user = await prisma.user.create({
      data: {
        email: `crash.${suffix}.${stamp}@example.com`,
        displayName: `Korisnik ${suffix}`,
        isActive: false,
        directoryObjectGuid: `guid-${suffix}-${stamp}`,
        directoryDeactivatedAt: new Date(Date.now() - 300 * day),
      },
    });
    const erasure = await prisma.privacyErasure.create({
      data: {
        userId: user.id,
        pseudonym: `Bivši korisnik #EF${suffix}`,
        status: 'QUEUED',
        requestedByUserId: ids.admin,
      },
    });
    return { user, erasure };
  };
  // Order by phase, not by timestamp: two rows written in the same millisecond must
  // not make the assertion flaky.
  const stepOrder = ['guard', 'content', 'audit', 'finalize', 'principal-context', 'ledger', 'reconcile'];
  const stepRows = async (erasureId: string) =>
    (await prisma.privacyErasureStep.findMany({ where: { erasureId } })).sort(
      (left, right) => stepOrder.indexOf(left.stepKey) - stepOrder.indexOf(right.stepKey),
    );

  it('a crash in finalize leaves PARTIAL naming the owed phase, and the worker resumes without redoing the closed ones', async () => {
    const { user, erasure } = await crashSubject('fin');
    const finalize = jest
      .spyOn(service as unknown as { finalizeUser: () => Promise<unknown> }, 'finalizeUser')
      .mockRejectedValueOnce(new Error('simulated process death'));

    const first = await service.execute(erasure.id);
    finalize.mockRestore();

    // The person was scrubbed; the record must not say "Failed".
    expect(first?.status).toBe('PARTIAL');
    expect(first?.error).toMatch(/^finalize: /);
    expect(first?.report).toMatchObject({
      stepsCompleted: ['guard', 'content', 'audit'],
      stepsOwed: 'finalize',
    });
    const firstSteps = await stepRows(erasure.id);
    expect(firstSteps.map((step) => `${step.stepKey}:${step.status}`)).toEqual([
      'guard:COMPLETED',
      'content:COMPLETED',
      'audit:COMPLETED',
      'finalize:FAILED',
    ]);
    expect(
      [...(first?.steps ?? [])]
        .sort((left, right) => stepOrder.indexOf(left.stepKey) - stepOrder.indexOf(right.stepKey))
        .map((step) => step.stepKey),
    ).toEqual(['guard', 'content', 'audit', 'finalize']);
    // A phase that was never reached has no row, so nobody can read its absence as success.
    expect(firstSteps.find((step) => step.stepKey === 'ledger')).toBeUndefined();

    const resumed = await service.maintain(new Date());
    const view = resumed.find((item) => item.id === erasure.id)!;
    expect(view.status).toBe('COMPLETED');
    expect(view.error).toBeNull();
    expect(view.completedAt).not.toBeNull();
    expect(view.report).toMatchObject({ steps: ['guard', 'content', 'audit', 'finalize', 'principal-context', 'ledger', 'reconcile'] });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).anonymizedAt).not.toBeNull();

    const secondSteps = await stepRows(erasure.id);
    expect(secondSteps.map((step) => `${step.stepKey}:${step.status}`)).toEqual([
      'guard:COMPLETED',
      'content:COMPLETED',
      'audit:COMPLETED',
      'finalize:COMPLETED',
      'principal-context:COMPLETED',
      'ledger:COMPLETED',
      'reconcile:COMPLETED',
    ]);
    // Closed phases were not run twice: their attempt counters are untouched. Only the
    // phase that failed was retried, and it was retried exactly once.
    expect(secondSteps.map((step) => `${step.stepKey}:${step.attempts}`)).toEqual([
      'guard:1',
      'content:1',
      'audit:1',
      'finalize:2',
      'principal-context:1',
      'ledger:1',
      'reconcile:1',
    ]);
    // No duplicated finalization audit entry.
    expect(
      await prisma.auditLog.count({
        where: { action: auditLogActions.privacySubjectAnonymized, entityId: user.id },
      }),
    ).toBe(1);
  });

  it('reconcile leftovers downgrade a finished run to PARTIAL, and the retry closes it once the leftovers are gone', async () => {
    const { user, erasure } = await crashSubject('rec');
    const reconcile = jest.spyOn(service as unknown as { reconcile: () => Promise<Record<string, number>> }, 'reconcile');
    reconcile.mockResolvedValueOnce({
      sessions: 0,
      notifications: 0,
      roles: 0,
      groups: 0,
      attachments: 0,
      userNotAnonymized: 0,
      userStillActive: 1,
    });

    const first = await service.execute(erasure.id);
    reconcile.mockRestore();

    expect(first?.status).toBe('PARTIAL');
    expect(first?.error).toContain('reconcile: reconcile_leftovers:userStillActive=1');
    expect(first?.report).toMatchObject({ stepsOwed: 'reconcile' });
    expect((await stepRows(erasure.id)).find((step) => step.stepKey === 'reconcile')?.status).toBe('FAILED');

    // The retry re-runs only `reconcile`; every destructive phase is already closed.
    const resumed = await service.maintain(new Date());
    expect(resumed.find((item) => item.id === erasure.id)?.status).toBe('COMPLETED');
    const steps = await stepRows(erasure.id);
    expect(steps.find((step) => step.stepKey === 'content')?.attempts).toBe(1);
    expect(steps.find((step) => step.stepKey === 'reconcile')).toMatchObject({ status: 'COMPLETED', attempts: 2 });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).isActive).toBe(false);
  });

  /**
   * W3.53 (`BA-privacy-10`): the ledger append is a phase, not a courtesy. A disk
   * failure must leave the erasure `PARTIAL` (the record says the off-database
   * copy is owed), and the maintenance retry must append exactly one entry - the
   * chain the restore depends on is not allowed to miss the erasure silently.
   */
  it('a failed ledger append leaves PARTIAL, and the retry appends once', async () => {
    const { erasure } = await crashSubject('led');
    const ledgerKey = Buffer.from('integration-ledger-key-0123456789');
    const file = path.join(uploadRoot, 'privacy-ledger', 'retry.jsonl');
    let failures = 1;
    const flaky = {
      append: async (candidate: Parameters<ErasureLedger['append']>[0]) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('simulated disk failure');
        }
        return new ErasureLedger(file, ledgerKey).append(candidate);
      },
    };
    const retrying = new AnonymizationService(
      prisma as never,
      { load: async () => ({ enabled: true, candidateAfterDays: 180, requireSecondApprover: false, deleteOwnAttachmentsDefault: false }) } as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      flaky as never,
    );

    const first = await retrying.execute(erasure.id);
    expect(first?.status).toBe('PARTIAL');
    expect(first?.report).toMatchObject({ stepsOwed: 'ledger' });
    expect((await stepRows(erasure.id)).find((step) => step.stepKey === 'ledger')?.status).toBe('FAILED');

    const resumed = await retrying.maintain(new Date());
    expect(resumed.map((view) => view.status)).toEqual(['COMPLETED']);
    const chain = await new ErasureLedger(file, ledgerKey).verify();
    expect(chain.broken).toBeNull();
    expect(chain.entries.map((row) => row.erasureId)).toEqual([erasure.id]);
  });

  it('a phase that keeps failing stops being resumed by the worker', async () => {
    const { erasure } = await crashSubject('cap');
    const reconcile = jest.spyOn(service as unknown as { reconcile: () => Promise<Record<string, number>> }, 'reconcile');
    reconcile.mockResolvedValue({
      sessions: 0,
      notifications: 0,
      roles: 0,
      groups: 0,
      attachments: 0,
      userNotAnonymized: 0,
      userStillActive: 1,
    });
    await service.execute(erasure.id); // attempt 1
    await service.maintain(new Date()); // attempt 2
    await service.maintain(new Date()); // attempt 3 — the cap
    const afterCap = await service.maintain(new Date());
    reconcile.mockRestore();

    const row = await prisma.privacyErasure.findUniqueOrThrow({ where: { id: erasure.id } });
    expect(row.status).toBe('PARTIAL');
    // The worker stops burning cycles on a phase that needs a human.
    expect(afterCap.find((item) => item.id === erasure.id)).toBeUndefined();
    expect((await stepRows(erasure.id)).find((step) => step.stepKey === 'reconcile')?.attempts).toBe(3);
  });
});
