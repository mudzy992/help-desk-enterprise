import { DbNull } from '@prisma/client/runtime/client';
import { enterChangeLogMaintenance } from '../../change-log/enter-change-log-maintenance';
import { buildSealedChangeLogDiff, sealedChangeLogReasons } from '../../change-log/sealed-change-log-diff';
import type { PrismaClient } from '../../../generated/prisma/client';
import { Prisma } from '../../../generated/prisma/client';
import { changeLogEntityTypes } from '../../change-log/change-log.constants';
import {
  computeConfigSnapshotIntegrity,
  type ConfigSnapshotIntegrity,
} from '../../config-versioning/config-snapshot-integrity';
import {
  redactConfigImportMeta,
  redactConfigShadowResult,
  redactConfigSnapshot,
} from '../../config-versioning/config-snapshot-redaction';
import { retentionRedactionMarker } from './retention-markers';
import type {
  RetentionBatch,
  RetentionExecutor,
  RetentionPreview,
} from './retention-executors';

/**
 * Versions per batch. A row is a multi-megabyte snapshot, and the batch rewrites one row
 * at a time inside a transaction, so the batch stays small enough to finish inside a
 * night while a backlog still drains.
 */
const configContentBatch = 25;

/**
 * W3.68 (`BA-config-versioning-16`): retention for the content of `ConfigVersion` rows.
 *
 * Until this executor existed a version kept everything it had ever held: the snapshot
 * (settings values - including the SMTP/inbound passwords and the captcha and audit
 * webhook secrets - service names, form schemas, template bodies, playbook instructions,
 * SLA calendars), the `ChangeLog` replica written next to it (reason plus the **full**
 * before/after snapshot) and the `importMeta` of a package import (`stepUp` identity and
 * the manual `mappings`). There was no delete path either, so nothing ever left. The
 * policy follows the other content categories:
 *
 * - the **skeleton** stays: the row, its version number, status, `createdAt`/
 *   `activatedAt`, the W3.67 fingerprint columns, and the shell of the snapshot
 *   (`schemaVersion`, `capturedAt`, `scopes`, `rollbackOfVersion`);
 * - the **content** goes: the snapshot is rewritten to an empty configuration, so the
 *   row still parses but describes nothing (see `config-snapshot-redaction.ts`);
 * - the **replicas** go with it: the `config_version` `ChangeLog` rows lose their reason
 *   and their `diff` (which carried the full snapshot twice);
 * - the **identity** goes: `createdByUserId` and `shadowedByUserId` are cleared, the
 *   `actorUserId` is dropped from `shadowResult` (the counters stay - they are the
 *   evidence), and `importMeta` keeps its provenance while `stepUp` and `mappings` go.
 *
 * Why one period for content *and* identity: the version without its content is only an
 * audit shell, and the person who made it is the last personal datum in that shell. Two
 * periods would mean keeping "who changed the configuration" longer than "what changed",
 * which is the opposite of what the matrix is for; the controller/DPO sets the period.
 *
 * The period counts from `COALESCE(activatedAt, createdAt)` - when the version became
 * (or was created as) the state of the installation. The row that is **ACTIVE** is never
 * touched: it is the configuration the installation is running on.
 *
 * Legal hold wins: a version created by a user under hold is skipped, exactly like the
 * problem, change and knowledge executors.
 *
 * Idempotency is the `snapshotRedactedAt` column, not a marker inside the JSON: the
 * emitted snapshot is a valid *empty* configuration, which is indistinguishable from a
 * genuinely empty one by content alone. The write is a compare-and-set
 * (`where: { id, snapshotRedactedAt: null }`), so two workers cannot redact the same row.
 *
 * The scan never loads the snapshot: the shell fields are projected by the database
 * (`snapshot -> 'scopes'`, `->> 'capturedAt'`, ...), because loading a 8 MB column to
 * replace it is the cost this executor exists to remove.
 */
export function createConfigContentRetentionExecutor(
  prisma: PrismaClient,
): RetentionExecutor {
  const category = 'configContent' as const;

  /**
   * Due rows: not yet redacted, not the active version, past the period, and nobody
   * involved under legal hold. Written as one SQL predicate because the anchor is a
   * `COALESCE` - Prisma cannot express it in a `where`.
   */
  function dueFilter(cutoff: Date): Prisma.Sql {
    return Prisma.sql`
      WHERE v."snapshotRedactedAt" IS NULL
        AND v."status"::text <> 'ACTIVE'
        AND COALESCE(v."activatedAt", v."createdAt") < ${cutoff}
        AND (
          v."createdByUserId" IS NULL
          OR EXISTS (
            SELECT 1 FROM "User" u
            WHERE u."id" = v."createdByUserId" AND u."legalHoldAt" IS NULL
          )
        )`;
  }

  async function preview(cutoff: Date): Promise<RetentionPreview> {
    const [row] = await prisma.$queryRaw<
      { count: number; oldest: Date | null; newest: Date | null; bytes: bigint | null }[]
    >`SELECT count(*)::int AS "count",
             min(COALESCE(v."activatedAt", v."createdAt")) AS "oldest",
             max(COALESCE(v."activatedAt", v."createdAt")) AS "newest",
             sum(COALESCE(v."snapshotBytes", 0))::bigint AS "bytes"
      FROM "ConfigVersion" v${dueFilter(cutoff)}`;
    return {
      count: Number(row?.count ?? 0),
      bytes: BigInt(row?.bytes ?? 0),
      oldestAt: row?.oldest instanceof Date ? row.oldest : null,
      newestAt: row?.newest instanceof Date ? row.newest : null,
    };
  }

  type DueRow = {
    readonly id: string;
    readonly version: number;
    readonly scopes: unknown;
    readonly capturedAt: string | null;
    readonly rollbackOfVersion: unknown;
    readonly importMeta: unknown;
    readonly shadowResult: unknown;
    readonly hasReleaseNotes: boolean;
    readonly snapshotBytes: number | null;
    /** `COALESCE(activatedAt, createdAt)`: what the period counts from. */
    readonly anchor: Date;
  };

  async function dueRows(cutoff: Date): Promise<DueRow[]> {
    return prisma.$queryRaw<DueRow[]>`
      SELECT v."id" AS "id",
             v."version" AS "version",
             v."snapshot" -> 'scopes' AS "scopes",
             v."snapshot" ->> 'capturedAt' AS "capturedAt",
             v."snapshot" -> 'rollbackOfVersion' AS "rollbackOfVersion",
             v."importMeta" AS "importMeta",
             v."shadowResult" AS "shadowResult",
             (v."releaseNotes" IS NOT NULL) AS "hasReleaseNotes",
             v."snapshotBytes" AS "snapshotBytes",
             COALESCE(v."activatedAt", v."createdAt") AS "anchor"
      FROM "ConfigVersion" v${dueFilter(cutoff)}
      ORDER BY COALESCE(v."activatedAt", v."createdAt") ASC, v."version" ASC
      LIMIT ${configContentBatch}`;
  }

  async function executeBatch(cutoff: Date): Promise<RetentionBatch> {
    const rows = await dueRows(cutoff);
    if (rows.length === 0) {
      return {
        items: 0,
        bytes: 0n,
        refs: [],
        oldestAt: null,
        newestAt: null,
        done: true,
        failures: 0,
      };
    }

    const now = new Date();
    const ids = rows.map((row) => row.id);
    let items = 0;
    let freed = 0n;

    await prisma.$transaction(async (transaction) => {
      for (const row of rows) {
        // The redaction needs the shell only, which the query already projected.
        const redacted = redactConfigSnapshot(
          {
            scopes: row.scopes,
            capturedAt: row.capturedAt ?? undefined,
            rollbackOfVersion: row.rollbackOfVersion,
          },
          // Fallback only: a snapshot without a readable `capturedAt` is dated by the
          // instant the row was created or activated.
          row.anchor,
        );
        const integrity: ConfigSnapshotIntegrity =
          computeConfigSnapshotIntegrity(redacted);
        const data: Prisma.ConfigVersionUncheckedUpdateManyInput = {
          snapshot: redacted as unknown as Prisma.InputJsonValue,
          snapshotHash: integrity.hash,
          snapshotBytes: integrity.bytes,
          snapshotRedactedAt: now,
          // Identity: the audit keeps "a version was created", not "by whom" past the
          // period. The FK is `onDelete: SetNull`, so the column is nullable by design.
          createdByUserId: null,
          shadowedByUserId: null,
        };
        if (row.hasReleaseNotes) {
          data.releaseNotes = retentionRedactionMarker;
        }
        if (row.importMeta !== null && row.importMeta !== undefined) {
          const meta = redactConfigImportMeta(row.importMeta);
          data.importMeta = meta === null ? DbNull : (meta as Prisma.InputJsonValue);
        }
        if (row.shadowResult !== null && row.shadowResult !== undefined) {
          const evidence = redactConfigShadowResult(row.shadowResult);
          data.shadowResult =
            evidence === null ? DbNull : (evidence as Prisma.InputJsonValue);
        }
        // Compare-and-set: a row another worker already redacted is left alone.
        const { count } = await transaction.configVersion.updateMany({
          where: { id: row.id, snapshotRedactedAt: null },
          data,
        });
        if (count !== 1) continue;
        items += 1;
        const before = BigInt(row.snapshotBytes ?? 0);
        const after = BigInt(integrity.bytes);
        if (before > after) freed += before - after;
      }
      // The replicas: the reason and the before/after snapshot pair of every change-log
      // entry that pointed at one of these versions.
      await enterChangeLogMaintenance(transaction, 'retention: configuration content');
      await transaction.changeLog.updateMany({
        where: {
          entityType: changeLogEntityTypes.configVersion,
          entityId: { in: ids },
          reason: { not: retentionRedactionMarker },
        },
        data: {
          reason: retentionRedactionMarker,
          diff: buildSealedChangeLogDiff(sealedChangeLogReasons.retention),
        },
      });
    });

    return {
      items,
      bytes: freed,
      // The version number identifies the row for an operator without its content.
      refs: rows.map((row) => `v${row.version}`),
      oldestAt: rows[0].anchor,
      newestAt: rows[rows.length - 1].anchor,
      done: rows.length < configContentBatch,
      failures: 0,
    };
  }

  return { category, preview, executeBatch };
}
