import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { enqueueStorageDeletion, storageDeletionNamespaces } from '../../../common/storage-write/storage-deletion';
import { auditLogActions, auditLogEntityTypes } from '../../audit-log/audit-log.constants';
import { recordAuditEntry } from '../../audit-log/record-audit-entry';
import { TICKET_ATTACHMENT_STORAGE } from '../../tickets/attachments/attachment-storage.token';
import type { TicketAttachmentStorage } from '../../tickets/attachments/attachments.types';
import { resolveUploadRoot } from '../../tickets/attachments/resolve-upload-root';
import type { PrivacyActor } from '../privacy-actor';
import { PrivacyConfigurationLoader } from '../privacy-configuration.loader';
import { privacyErrorCodes, privacyLimits, type ExportStatus } from '../privacy.constants';
import { PrivacyError } from '../privacy.error';
import { PrivacyIntentService } from '../outbox/privacy-intent.service';
import {
  clampPrivacyLimit,
  decodePrivacyCursor,
  privacyCursorWhere,
  toPrivacyPage,
  type PrivacyPage,
  type PrivacyPageQuery,
} from '../listing/privacy-page';
import { ExportBuilder, type ExportSummary } from './export-builder';
import { createExportDecryptStream, createExportEncryptStream, readExportDecryptionKeys, readExportMasterKey } from './export-cipher';
import { trackExportDelivery, type ExportDeliveryReason } from './export-delivery';

export const PRIVACY_EXPORT_ROOT = Symbol('PRIVACY_EXPORT_ROOT');
export const defaultPrivacyExportRoot = () => path.join(resolveUploadRoot(), 'privacy-exports');

/**
 * W3.48 (`BA-privacy-05`): one place that turns a manifest `stagingKey` into the
 * file to unlink. Refuses anything that could escape the export root, because the
 * key comes from the database and ends up in `unlink`.
 */
export function privacyExportFilePath(root: string, storageKey: string): string {
  const file = path.resolve(root, storageKey);
  const prefix = path.resolve(root) + path.sep;
  if (!file.startsWith(prefix)) throw new Error('invalid_export_storage_key');
  return file;
}

/** Manifest keys for a temporary `.part` are prefixed so the reconciler never confuses them with the export itself. */
export const privacyExportPartKeyPrefix = 'part:';
export const privacyExportPartKey = (id: string) => `${privacyExportPartKeyPrefix}${id}`;

export type ExportView = {
  readonly id: string;
  readonly subjectUserId: string;
  readonly subjectName: string;
  readonly requestId: string | null;
  readonly status: ExportStatus;
  readonly includeAttachments: boolean;
  readonly includeInternalNotes: boolean;
  readonly sizeBytes: number | null;
  /** Deliveries that reached the end of the stream (W3.49). */
  readonly downloadCount: number;
  /** Deliveries that were started, including the ones that failed or were aborted. */
  readonly downloadAttempts: number;
  readonly lastDeliveredAt: string | null;
  readonly error: string | null;
  /** W3.51 (`BA-privacy-08`): the archive hit a budget and is incomplete. */
  readonly truncated: boolean;
  readonly requestedByUserId: string | null;
  /** Only the person who started the export may download it (§5.1). */
  readonly canDownload: boolean;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
};

const exportSelect = {
  id: true,
  subjectUserId: true,
  requestId: true,
  status: true,
  includeAttachments: true,
  includeInternalNotes: true,
  sizeBytes: true,
  downloadCount: true,
  downloadAttempts: true,
  lastDeliveredAt: true,
  error: true,
  truncated: true,
  requestedByUserId: true,
  expiresAt: true,
  createdAt: true,
  completedAt: true,
} as const;

type ExportRow = {
  id: string;
  subjectUserId: string;
  requestId: string | null;
  status: string;
  includeAttachments: boolean;
  includeInternalNotes: boolean;
  sizeBytes: number | null;
  downloadCount: number;
  downloadAttempts: number;
  lastDeliveredAt: Date | null;
  error: string | null;
  truncated: boolean;
  requestedByUserId: string | null;
  expiresAt: Date | null;
  createdAt: Date;
  completedAt: Date | null;
};

/**
 * Paket 2.6 (§5): data-subject export. The API queues a request, the worker
 * builds the ZIP and stores it encrypted; the requester downloads it (fresh
 * MFA, counted, audited) until the link expires, then the file is deleted.
 */
@Injectable()
export class PrivacyExportService {
  private readonly logger = new Logger(PrivacyExportService.name);
  private readonly builder: ExportBuilder;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configurationLoader: PrivacyConfigurationLoader,
    @Inject(TICKET_ATTACHMENT_STORAGE) attachmentStorage: TicketAttachmentStorage,
    @Inject(PRIVACY_EXPORT_ROOT) private readonly root: string,
    private readonly intents: PrivacyIntentService,
  ) {
    this.builder = new ExportBuilder(prisma, attachmentStorage);
  }

  async create(
    input: {
      readonly subjectUserId: string;
      readonly requestId?: string;
      readonly includeAttachments?: boolean;
      readonly includeInternalNotes?: boolean;
      readonly internalNotesReason?: string;
    },
    actor: PrivacyActor,
  ): Promise<{ readonly view: ExportView; readonly queued: boolean }> {
    const subject = await this.prisma.user.findUnique({ where: { id: input.subjectUserId }, select: { id: true } });
    if (subject === null) throw new PrivacyError(privacyErrorCodes.notFound);
    const reason = input.internalNotesReason?.trim() ?? '';
    if (input.includeInternalNotes === true && reason.length < 10) {
      throw new PrivacyError(privacyErrorCodes.invalidInput, { field: 'internalNotesReason' });
    }
    if (input.requestId !== undefined) {
      const linked = await this.prisma.dataSubjectRequest.count({ where: { id: input.requestId } });
      if (linked === 0) throw new PrivacyError(privacyErrorCodes.invalidInput, { field: 'requestId' });
    }
    if (readExportMasterKey() === null) throw new PrivacyError(privacyErrorCodes.invalidInput, { reason: 'export_key_missing' });
    const configuration = await this.configurationLoader.load();
    const actorId = actor.principal.subjectId;
    const created = await this.prisma.$transaction(async (transaction) => {
      const running = await transaction.privacyExport.count({
        where: { subjectUserId: input.subjectUserId, status: { in: ['QUEUED', 'RUNNING'] } },
      });
      if (running > 0) throw new PrivacyError(privacyErrorCodes.alreadyRunning);
      const row = await transaction.privacyExport.create({
        data: {
          subjectUserId: input.subjectUserId,
          requestId: input.requestId ?? null,
          status: 'QUEUED',
          includeAttachments: input.includeAttachments ?? configuration.exportIncludeAttachmentsDefault,
          includeInternalNotes: input.includeInternalNotes === true,
          internalNotesReason: input.includeInternalNotes === true ? reason.slice(0, 1000) : null,
          requestedByUserId: actorId,
        },
        select: { id: true, includeAttachments: true, includeInternalNotes: true },
      });
      await recordAuditEntry(transaction as never, {
        action: auditLogActions.privacyExportRequested,
        entityType: auditLogEntityTypes.privacyExport,
        entityId: row.id,
        metadata: {
          subjectUserId: input.subjectUserId,
          includeAttachments: row.includeAttachments,
          includeInternalNotes: row.includeInternalNotes,
          // The admin's own justification for including others' notes (§5.1).
          internalNotesReason: row.includeInternalNotes ? reason.slice(0, 500) : null,
          requestId: input.requestId ?? null,
        },
        actorUserId: actorId,
        requestId: actor.requestId,
      });
      // W3.52 (`BA-privacy-09`): the request and the intent to build it commit
      // together. `QUEUED` therefore means "a worker will get this", not "we hope
      // the queue call after the commit succeeded".
      await this.intents.exportBuild(transaction as never, row.id);
      return row;
    });
    return { view: await this.get(created.id, actorId), queued: true };
  }

  /**
   * W3.54 (`BA-privacy-11`): `createdAt desc, id desc` with a keyset cursor, plus
   * the total and the backlog of exports still waiting for a worker.
   */
  async list(
    actorUserId: string,
    page: PrivacyPageQuery & { readonly status?: string } = {},
  ): Promise<PrivacyPage<ExportView>> {
    const limit = clampPrivacyLimit(page.limit);
    const cursor = decodePrivacyCursor(page.cursor);
    const baseWhere = page.status === undefined ? {} : { status: page.status };
    const [rows, total, backlog] = await Promise.all([
      this.prisma.privacyExport.findMany({
        where: { AND: [baseWhere, privacyCursorWhere('createdAt', cursor, 'desc')] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: exportSelect,
      }) as Promise<ExportRow[]>,
      this.prisma.privacyExport.count({ where: baseWhere }),
      this.prisma.privacyExport.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } }),
    ]);
    return toPrivacyPage({
      rows: await this.toViews(rows, actorUserId),
      limit,
      total,
      backlog,
      cursorOf: (view) => ({ k: view.createdAt, id: view.id }),
    });
  }

  async get(id: string, actorUserId: string): Promise<ExportView> {
    const row = (await this.prisma.privacyExport.findUnique({ where: { id }, select: exportSelect })) as ExportRow | null;
    if (row === null) throw new PrivacyError(privacyErrorCodes.notFound);
    return (await this.toViews([row], actorUserId))[0];
  }

  /**
   * Download (the identity check is done by the caller). Decrypts on the fly;
   * every segment is authenticated before it is sent.
   *
   * W3.49 (`BA-privacy-06`): opening the stream is an **attempt**, not a
   * delivery. The attempt is written before the first byte is read, and the
   * delivery (`downloadCount` + `privacy.export.downloaded`) is written by
   * `trackExportDelivery` when the consumer really reached the end. A missing
   * file, a corrupt ciphertext or a client that disconnects is recorded as
   * `privacy.export.download_failed` with its reason - never as a download.
   */
  async openDownload(
    id: string,
    actor: PrivacyActor,
    now: Date = new Date(),
  ): Promise<{ stream: Readable; filename: string; whenSettled: () => Promise<void> }> {
    const actorId = actor.principal.subjectId;
    const row = await this.assertDownloadable(id, actorId, now);
    const key = readExportMasterKey();
    if (key === null) throw new PrivacyError(privacyErrorCodes.exportNotReady);
    const file = this.filePath(row.id);
    const attempt = await this.recordDownloadAttempt(row.id, row.subjectUserId, actorId, actor.requestId);
    try {
      await stat(file);
    } catch {
      await this.recordDeliveryFailure(row.id, row.subjectUserId, actorId, actor.requestId, attempt, 0, 'file_missing');
      throw new PrivacyError(privacyErrorCodes.exportExpired);
    }
    const startedAt = Date.now();
    const decrypt = createExportDecryptStream(readExportDecryptionKeys());
    const source = createReadStream(file);
    source.on('error', (error) => decrypt.destroy(error));
    // The file feeds the cipher; the tracker only watches what comes out of it.
    source.pipe(decrypt);
    const delivery = trackExportDelivery({
      stream: decrypt,
      startedAt,
      logger: this.logger,
      sink: {
        settle: (result) =>
          result.delivered
            ? this.recordDelivery(row.id, row.subjectUserId, actorId, actor.requestId, result.bytes, result.durationMs)
            : this.recordDeliveryFailure(
                row.id,
                row.subjectUserId,
                actorId,
                actor.requestId,
                attempt,
                result.bytes,
                result.reason ?? 'read_failed',
              ),
      },
    });
    return { stream: delivery.stream, filename: `izvoz-licnih-podataka-${row.id}.zip`, whenSettled: delivery.whenSettled };
  }

  /** The attempt is durable before the first byte: a crash mid-stream is still visible. */
  private async recordDownloadAttempt(
    id: string,
    subjectUserId: string,
    actorUserId: string,
    requestId: string | null,
  ): Promise<number> {
    return this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.privacyExport.update({
        where: { id },
        data: { downloadAttempts: { increment: 1 }, lastDownloadAt: new Date() },
        select: { downloadAttempts: true },
      });
      await recordAuditEntry(transaction as never, {
        action: auditLogActions.privacyExportDownloadAttempted,
        entityType: auditLogEntityTypes.privacyExport,
        entityId: id,
        metadata: { subjectUserId, download: updated.downloadAttempts },
        actorUserId,
        requestId,
      });
      return updated.downloadAttempts;
    });
  }

  private async recordDelivery(
    id: string,
    subjectUserId: string,
    actorUserId: string,
    requestId: string | null,
    bytes: number,
    durationMs: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.privacyExport.update({
        where: { id },
        data: { downloadCount: { increment: 1 }, lastDeliveredAt: new Date() },
        select: { downloadCount: true },
      });
      await recordAuditEntry(transaction as never, {
        action: auditLogActions.privacyExportDownloaded,
        entityType: auditLogEntityTypes.privacyExport,
        entityId: id,
        metadata: { subjectUserId, download: updated.downloadCount, bytes, durationMs },
        actorUserId,
        requestId,
      });
    });
  }

  private async recordDeliveryFailure(
    id: string,
    subjectUserId: string,
    actorUserId: string,
    requestId: string | null,
    attempt: number,
    bytes: number,
    reason: ExportDeliveryReason,
  ): Promise<void> {
    await recordAuditEntry(this.prisma as never, {
      action: auditLogActions.privacyExportDownloadFailed,
      entityType: auditLogEntityTypes.privacyExport,
      entityId: id,
      metadata: { subjectUserId, download: attempt, bytes, reason },
      actorUserId,
      requestId,
    });
  }

  /** Checks before asking for MFA, so a wrong request fails fast. */
  async assertDownloadable(id: string, actorUserId: string, now: Date = new Date()) {
    const row = await this.prisma.privacyExport.findUnique({
      where: { id },
      select: { id: true, status: true, expiresAt: true, requestedByUserId: true, subjectUserId: true, downloadCount: true },
    });
    if (row === null) throw new PrivacyError(privacyErrorCodes.notFound);
    if (row.requestedByUserId !== actorUserId) throw new PrivacyError(privacyErrorCodes.forbidden);
    if (row.status === 'EXPIRED' || (row.expiresAt !== null && row.expiresAt <= now)) {
      throw new PrivacyError(privacyErrorCodes.exportExpired);
    }
    if (row.status !== 'READY') throw new PrivacyError(privacyErrorCodes.exportNotReady);
    return row;
  }

  /** Worker: builds one export. A crashed run (RUNNING > 30 min) is taken over. */
  async execute(id: string, now: Date = new Date()): Promise<ExportSummary | null> {
    const claimed = await this.prisma.privacyExport.updateMany({
      where: {
        id,
        OR: [
          { status: 'QUEUED' },
          { status: 'RUNNING', updatedAt: { lt: new Date(now.getTime() - privacyLimits.staleJobMs) } },
        ],
      },
      data: { status: 'RUNNING', error: null },
    });
    if (claimed.count === 0) return null;
    const temporary = path.join(this.root, `${id}.part`);
    try {
      const key = readExportMasterKey();
      if (key === null) throw new Error('export_key_missing');
      const row = await this.prisma.privacyExport.findUniqueOrThrow({
        where: { id },
        select: {
          subjectUserId: true,
          includeAttachments: true,
          includeInternalNotes: true,
          requestedByUserId: true,
        },
      });
      const requester =
        row.requestedByUserId === null
          ? null
          : await this.prisma.user.findUnique({ where: { id: row.requestedByUserId }, select: { displayName: true } });
      const configuration = await this.configurationLoader.load();
      const { zip, summary } = await this.builder.build({
        subjectUserId: row.subjectUserId,
        requestedByUserId: row.requestedByUserId,
        includeAttachments: row.includeAttachments,
        includeInternalNotes: row.includeInternalNotes,
        maxAttachmentBytes: configuration.exportMaxAttachmentBytes,
        limits: {
          maxRows: configuration.exportMaxRows,
          maxBytes: configuration.exportMaxContentBytes,
          maxDurationMs: configuration.exportMaxBuildMs,
        },
        exportedByName: requester?.displayName ?? 'system',
        now,
      });
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await pipeline(
        zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 6 } }),
        createExportEncryptStream(key),
        createWriteStream(temporary, { mode: 0o600 }),
      );
      await rename(temporary, this.filePath(id));
      if (summary.truncated) {
        // W3.51: a truncated export is still delivered; the log is how an
        // operator learns that the budget, not the data, ended the package.
        this.logger.warn(
          `privacy_export_truncated export=${id} rows=${summary.rows} bytes=${summary.contentBytes} ` +
            `reason=${summary.truncations[0]?.reason ?? 'n/a'} ` +
            `categories=${[...summary.truncations, ...summary.notBuilt].map((entry) => `${entry.category}:${entry.reason}`).join(',')}`,
        );
      }
      const { size } = await stat(this.filePath(id));
      const completedAt = new Date();
      await this.prisma.privacyExport.update({
        where: { id },
        data: {
          status: 'READY',
          storageKey: `${id}.hdx`,
          sizeBytes: Math.min(size, 2_147_483_647),
          truncated: summary.truncated,
          completedAt,
          expiresAt: new Date(completedAt.getTime() + configuration.exportLinkValidDays * 86_400_000),
        },
      });
      return summary;
    } catch (error) {
      // W3.48: a half-written `.part` is an orphan too. Deleting it best-effort
      // keeps the common path quiet; when the unlink itself fails, the manifest
      // remembers the file so the reconciler (or an operator) can still get rid
      // of it instead of leaving it invisible in the export root.
      try {
        await unlink(temporary);
      } catch (unlinkError) {
        await enqueueStorageDeletion(this.prisma, {
          id: randomUUID(),
          namespace: storageDeletionNamespaces.privacyExport,
          key: privacyExportPartKey(id),
          storageKey: `${id}.part`,
        }).catch(() => undefined);
        this.logger.warn(
          `privacy_export_part_delete_failed export=${id} reason=${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`privacy_export_failed export=${id} reason=${message}`);
      await this.prisma.privacyExport.update({ where: { id }, data: { status: 'FAILED', error: message.slice(0, 1000) } });
      return null;
    }
  }

  /**
   * Worker: expire links and resume forgotten jobs. Returns ids to (re)queue.
   *
   * W3.48 (`BA-privacy-05`): expiring is no longer "unlink, ignore the error,
   * call it EXPIRED". The file deletion becomes a manifest row in the same
   * transaction that would have flipped the status, and the reconciler flips it
   * to EXPIRED only after the unlink actually succeeded. Between the two the row
   * stays READY but `expiresAt` is in the past, which already blocks the download
   * (`assertDownloadable`), so nothing is downloadable and nothing claims to be
   * gone while it is still on disk. A failing unlink is a retried, then
   * quarantined, intent - never a silent `catch`.
   */
  async maintain(now: Date = new Date()): Promise<string[]> {
    const expired = await this.prisma.privacyExport.findMany({
      where: { status: 'READY', expiresAt: { lte: now } },
      select: { id: true, storageKey: true },
      take: 100,
    });
    for (const row of expired) {
      try {
        // Idempotent on `namespace + key`: the next tick finds the row instead of
        // enqueuing a second deletion for the same file.
        await this.prisma.$transaction(async (transaction) => {
          await enqueueStorageDeletion(transaction, {
            id: randomUUID(),
            namespace: storageDeletionNamespaces.privacyExport,
            key: row.id,
            storageKey: row.storageKey ?? `${row.id}.hdx`,
          });
        });
      } catch (error) {
        this.logger.warn(
          `privacy_export_expiry_intent_failed export=${row.id} reason=${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const pending = await this.prisma.privacyExport.findMany({
      where: {
        OR: [
          { status: 'QUEUED', updatedAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
          { status: 'RUNNING', updatedAt: { lt: new Date(now.getTime() - privacyLimits.staleJobMs) } },
        ],
      },
      select: { id: true },
      take: 5,
    });
    return pending.map((row) => row.id);
  }

  private filePath(id: string): string {
    if (!/^[a-z0-9]+$/i.test(id)) throw new Error('invalid_export_id');
    return path.join(this.root, `${id}.hdx`);
  }

  private async toViews(rows: ExportRow[], actorUserId: string): Promise<ExportView[]> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.subjectUserId))] } },
      select: { id: true, displayName: true },
    });
    const names = new Map(users.map((user) => [user.id, user.displayName]));
    return rows.map((row) => ({
      id: row.id,
      subjectUserId: row.subjectUserId,
      subjectName: names.get(row.subjectUserId) ?? '—',
      requestId: row.requestId,
      status: row.status as ExportStatus,
      includeAttachments: row.includeAttachments,
      includeInternalNotes: row.includeInternalNotes,
      sizeBytes: row.sizeBytes,
      downloadCount: row.downloadCount,
      downloadAttempts: row.downloadAttempts,
      lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
      error: row.error,
      truncated: row.truncated,
      requestedByUserId: row.requestedByUserId,
      canDownload:
        row.status === 'READY' &&
        (row.expiresAt === null || row.expiresAt > new Date()) &&
        row.requestedByUserId === actorUserId,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
    }));
  }
}
