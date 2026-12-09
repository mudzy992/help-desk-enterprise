import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  enqueueStorageDeletion,
  storageDeletionNamespaces,
} from '../../../common/storage-write/storage-deletion';
import { InboundRawStore } from '../../inbound-email/inbound-raw-store';
import { INBOUND_RAW_STORE } from '../anonymization/anonymization.service';
import { PRIVACY_EXPORT_ROOT, privacyExportFilePath, privacyExportPartKeyPrefix } from '../export/export.service';

const intervalMs = 5_000;
const leaseMs = 60_000;
const batch = 25;

type Intent = {
  id: string;
  namespace: string;
  key: string;
  stagingKey: string;
  attempts: number;
  maxAttempts: number;
};

/**
 * W3.48 (`BA-privacy-05`): the second half of every privacy deletion.
 *
 * The first half (the transaction that enqueues the manifest row) lives next to
 * the data it changes: retention, erasure, export expiry. This service takes the
 * file away afterwards, under a lease, with backoff - exactly like the ticket
 * attachment reconciler does, because "delete a blob after the row" is one
 * problem and deserves one implementation.
 *
 * Rules it keeps:
 *  - the file is deleted only after the row that referenced it is already gone
 *    (or, for an export, after the row can no longer be downloaded);
 *  - the export flips to EXPIRED only once the unlink succeeded, so nothing ever
 *    reports "deleted" while bytes are still on disk;
 *  - the inbound `.eml` is already unreachable (its key was nulled in the same
 *    transaction as the intent), so a failing unlink is retried, not exposed;
 *  - a give-up leaves a FAILED row with `lastError`, never a bare orphan: the
 *    quarantine is explicit and queryable.
 */
@Injectable()
export class PrivacyDeletionReconciler implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(PrivacyDeletionReconciler.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PRIVACY_EXPORT_ROOT) private readonly exportRoot: string,
    @Inject(INBOUND_RAW_STORE) private readonly inboundRawStore: InboundRawStore,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.drain().catch(() => undefined), intervalMs);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  async drain(): Promise<void> {
    for (let index = 0; index < batch; index += 1) {
      if (!(await this.reconcileOne())) return;
    }
  }

  async reconcileOne(): Promise<boolean> {
    const owner = randomUUID();
    const rows = await this.prisma.$queryRaw<Intent[]>`
      WITH candidate AS (
        SELECT "id" FROM "StorageWriteIntent"
        WHERE "namespace" IN (${storageDeletionNamespaces.privacyExport}, ${storageDeletionNamespaces.inboundRaw})
          AND (("status" = 'PENDING_PROMOTION' AND "nextAttemptAt" <= NOW())
            OR ("status" = 'PROCESSING' AND "leaseExpiresAt" <= NOW()))
          AND "attempts" < "maxAttempts"
        ORDER BY "nextAttemptAt", "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE "StorageWriteIntent" intent
      SET "status" = 'PROCESSING', "ownerToken" = ${owner}::uuid,
          "leaseExpiresAt" = ${new Date(Date.now() + leaseMs)},
          "attempts" = intent."attempts" + 1, "updatedAt" = NOW()
      FROM candidate WHERE intent."id" = candidate."id" RETURNING intent.*`;
    const row = rows[0];
    if (row === undefined) return false;
    try {
      await this.removeFile(row);
      await this.prisma.$transaction(async (transaction) => {
        await transaction.storageWriteIntent.updateMany({
          where: { id: row.id, status: 'PROCESSING', ownerToken: owner },
          data: { status: 'READY', readyAt: new Date(), ownerToken: null, leaseExpiresAt: null, lastError: null },
        });
        if (this.isExpiredExport(row)) {
          // Only now may the row call itself EXPIRED: the bytes are gone.
          await transaction.privacyExport.updateMany({
            where: { id: row.key, status: 'READY', expiresAt: { not: null } },
            data: { status: 'EXPIRED', storageKey: null },
          });
        }
      });
      return true;
    } catch (error) {
      const terminal = row.attempts >= row.maxAttempts;
      const lastError = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000);
      await this.prisma.storageWriteIntent.updateMany({
        where: { id: row.id, status: 'PROCESSING', ownerToken: owner },
        data: {
          status: terminal ? 'FAILED' : 'PENDING_PROMOTION',
          ownerToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 1000 * 2 ** Math.min(row.attempts - 1, 12))),
          lastError,
        },
      });
      this.logger.warn(
        `privacy_deletion_failed namespace=${row.namespace} key=${row.key} attempt=${row.attempts} terminal=${terminal} reason=${lastError}`,
      );
      return true;
    }
  }

  /** The intent for an export's own file (not its `.part`) is the one that may flip the status. */
  private isExpiredExport(row: Intent): boolean {
    return (
      row.namespace === storageDeletionNamespaces.privacyExport &&
      !row.key.startsWith(privacyExportPartKeyPrefix)
    );
  }

  private async removeFile(row: Intent): Promise<void> {
    if (row.namespace === storageDeletionNamespaces.inboundRaw) {
      await this.inboundRawStore.remove(row.stagingKey);
      return;
    }
    try {
      await unlink(privacyExportFilePath(this.exportRoot, row.stagingKey));
    } catch (error) {
      // Already gone is the outcome we wanted - a retry must not be recorded as
      // a failure that quarantines a healthy row.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

/** Exported for the operator-facing docs and the tests: the manifest rows this service owns. */
export const privacyDeletionNamespaces = [
  storageDeletionNamespaces.privacyExport,
  storageDeletionNamespaces.inboundRaw,
] as const;

export { enqueueStorageDeletion };
