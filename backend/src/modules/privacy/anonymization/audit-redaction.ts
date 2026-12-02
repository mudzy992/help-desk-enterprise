import type { PrismaService } from '../../../common/prisma/prisma.service';
import { appendAuditLog } from '../../audit-log/append-audit-log';
import { auditHashVersions } from '../../audit-log/build-canonical-audit-payload';
import { computeAuditLogHash } from '../../audit-log/compute-audit-log-hash';
import {
  auditLogActions,
  auditLogEntityTypes,
  auditLogGenesisHash,
  auditLogMaintenanceLockKey,
} from '../../audit-log/audit-log.constants';
import {
  auditChainEpochKinds,
  auditChainHeadsDigest,
  insertAuditChainEpoch,
  type AuditChainEpochEntryInput,
  type AuditChainHeads,
} from '../../audit-log/audit-chain-epoch';
import type { AuditHashAlgorithm } from '../../audit-log/audit-log.types';
import type { TextScrubber } from './text-scrubber';

const scanBatch = 500;
const rewriteBatch = 500;

export type AuditRedactionResult = {
  readonly redacted: number;
  readonly sealed: number;
  /** `null` when nothing was redacted, so no rewrite and no epoch happened. */
  readonly epochId: string | null;
  readonly epochSequence: number | null;
};

type ChainRow = {
  readonly id: string;
  readonly createdAt: Date;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly actorUserId: string | null;
  readonly requestId: string | null;
  readonly organizationalUnitId: string | null;
  readonly hash: string;
  readonly previousHash: string | null;
  readonly hashVersion: number;
  readonly hashAlgorithm: string;
  readonly metadataDigest: string | null;
  readonly chainPartition: string;
  readonly actionSchemaVersion: number;
  readonly redactedAt: Date | null;
};

const chainRowSelect = {
  id: true,
  createdAt: true,
  action: true,
  entityType: true,
  entityId: true,
  actorUserId: true,
  requestId: true,
  organizationalUnitId: true,
  hash: true,
  previousHash: true,
  hashVersion: true,
  hashAlgorithm: true,
  metadataDigest: true,
  chainPartition: true,
  actionSchemaVersion: true,
  redactedAt: true,
} as const;

function chainPartitionOf(row: Pick<ChainRow, 'hashVersion' | 'chainPartition'>): string {
  return row.hashVersion === auditHashVersions.v5 || row.hashVersion === auditHashVersions.v6
    ? row.chainPartition
    : 'global';
}

/**
 * Re-derives one row's hash from what the row still commits to.
 *
 * v4+ also commit the row id, the creation time and `redactedAt`, which is
 * exactly why a redaction moves hashes downstream: the redacted row's
 * `redactedAt` is no longer null. `metadataDigest` is deliberately *not*
 * recomputed — it stays the commitment to what the row said before the erasure,
 * so the content can never be "proven" by the text that replaced it.
 */
function recomputeRowHash(row: ChainRow, previousHash: string): string {
  const version = row.hashVersion;
  const hashAlgorithm = row.hashAlgorithm as AuditHashAlgorithm;
  return computeAuditLogHash({
    previousHash,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    metadata: {},
    actorUserId: row.actorUserId,
    requestId: row.requestId,
    organizationalUnitId: row.organizationalUnitId,
    hashAlgorithm,
    hashVersion: version as never,
    metadataDigest: row.metadataDigest ?? '',
    ...(version >= auditHashVersions.v4
      ? {
          rowId: row.id,
          createdAt: row.createdAt,
          redactedAt: row.redactedAt ?? null,
          ...(version >= auditHashVersions.v5 ? { chainPartition: chainPartitionOf(row) } : {}),
          ...(version === auditHashVersions.v6 ? { actionSchemaVersion: row.actionSchemaVersion ?? 0 } : {}),
        }
      : {}),
  });
}

/**
 * Paket 2.6 (§6.5): audit metadata that names the person is scrubbed and the row
 * is marked `redactedAt`. v2 rows still verify fully (the hash covers the
 * digest); v1 rows become "sealed" (link verified, content not).
 *
 * W3.15 (`BA-privacy-04`): because `redactedAt` is committed into the v4+ hash,
 * a redaction rewrites the redacted rows *and every later row of their
 * partitions*. That rewrite is now recorded as an `AuditChainEpoch` (heads
 * before/after, one entry per rewritten row with the hash it carried before) in
 * the same transaction, so:
 *
 * - a crash rolls back hashes, entries and the `audit.redacted` marker together;
 * - completeness has no 2000-row cap — the manifest is a table, not metadata;
 * - verification can tell "the chain was rewritten by this erasure" from
 *   "somebody re-derived the chain", which used to look identical.
 *
 * The rewrite starts at the first redacted row in chain order and stops as soon
 * as every touched partition has converged; it never loads the chain into
 * memory.
 */
export async function redactAuditForSubject(
  prisma: PrismaService,
  input: {
    readonly userId: string;
    readonly email: string;
    readonly ticketIds: readonly string[];
    readonly scrubber: TextScrubber;
    readonly erasureId: string;
    readonly actorUserId: string | null;
    /**
     * W2.47 (`BA-users-09`): keyed pseudonyms of the subject's identifiers (the erasure
     * tombstones). A row that carries a fingerprint names this person without naming them, so
     * the erasure has to find it — that is what a deletion entry written after the account was
     * hard-deleted leaves behind.
     */
    readonly fingerprints?: readonly string[];
  },
): Promise<AuditRedactionResult> {
  return prisma.$transaction(async (transaction) => {
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${auditLogMaintenanceLockKey})`;
    const needle = input.email.toLowerCase();
    const entityIds = [input.userId, ...input.ticketIds];
    // Hex fingerprints only, so a LIKE pattern needs no escaping.
    const fingerprintPatterns = (input.fingerprints ?? [])
      .filter((value) => /^[0-9a-f]{32,64}$/i.test(value))
      .map((value) => `%${value}%`);
    const redactedAt = new Date();
    const changed: { rowId: string; previousHash: string | null; previousRowHash: string; hashVersion: number; previousRedactedAt: Date | null }[] = [];
    let redacted = 0;
    let sealed = 0;
    let cursor = '';
    type ScanRow = { id: string; hash: string; previousHash: string | null; hashVersion: number; metadata: unknown; actorUserId: string | null; entityId: string; redactedAt: Date | null };
    /*
      The fingerprint clause is only added when there is something to look for: an empty array is a
      useless round-trip through `ANY(...)` and would silently widen the predicate if it ever became
      `LIKE %%`.
    */
    const scan = (fromCursor: string): Promise<ScanRow[]> =>
      fingerprintPatterns.length === 0
        ? transaction.$queryRaw<ScanRow[]>`
            SELECT "id", "hash", "previousHash", "hashVersion", "metadata", "actorUserId", "entityId", "redactedAt"
            FROM "AuditLog"
            WHERE "id" > ${fromCursor}
              AND "metadata" IS NOT NULL
              AND (
                "actorUserId" = ${input.userId}
                OR "entityId" = ANY(${entityIds}::text[])
                OR position(${needle} in lower("metadata"::text)) > 0
              )
            ORDER BY "id"
            LIMIT ${scanBatch}`
        : transaction.$queryRaw<ScanRow[]>`
            SELECT "id", "hash", "previousHash", "hashVersion", "metadata", "actorUserId", "entityId", "redactedAt"
            FROM "AuditLog"
            WHERE "id" > ${fromCursor}
              AND "metadata" IS NOT NULL
              AND (
                "actorUserId" = ${input.userId}
                OR "entityId" = ANY(${entityIds}::text[])
                OR position(${needle} in lower("metadata"::text)) > 0
                OR "metadata"::text LIKE ANY(${fingerprintPatterns}::text[])
              )
            ORDER BY "id"
            LIMIT ${scanBatch}`;
    for (;;) {
      const rows = await scan(cursor);
      if (rows.length === 0) break;
      for (const row of rows) {
        const result = input.scrubber.scrubJson(row.metadata);
        const carriesFingerprint = fingerprintPatterns.some((pattern) =>
          JSON.stringify(row.metadata ?? '').includes(pattern.slice(1, -1)),
        );
        const directlyRelated =
          row.actorUserId === input.userId ||
          entityIds.includes(row.entityId) ||
          carriesFingerprint;
        if (result.count === 0 && !directlyRelated) continue;
        await transaction.auditLog.update({
          where: { id: row.id },
          data: { metadata: result.value as never, redactedAt },
        });
        changed.push({
          rowId: row.id,
          previousHash: row.previousHash,
          previousRowHash: row.hash,
          hashVersion: row.hashVersion,
          previousRedactedAt: row.redactedAt ?? null,
        });
        redacted += 1;
        if (row.hashVersion === auditHashVersions.v1) sealed += 1;
      }
      cursor = rows[rows.length - 1].id;
      if (rows.length < scanBatch) break;
    }
    if (redacted === 0) return { redacted, sealed, epochId: null, epochSequence: null };

    const firstRow = await transaction.auditLog.findFirst({
      where: { id: { in: changed.map((entry) => entry.rowId) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, createdAt: true },
    });
    if (firstRow === null) throw new Error('AUDIT_REDACTION_ANCHOR_ROW_MISSING');
    const changedById = new Map(changed.map((entry) => [entry.rowId, entry]));

    // Chain order from the first redacted row onwards; `''` sorts before every id.
    const heads = new Map<string, string>();
    const preHeads: Record<string, string> = {};
    const touched = new Set<string>();
    const converged = new Set<string>();
    let lastRowId = firstRow.id;
    let rewriteCursor: { createdAt: Date; id: string } = { createdAt: firstRow.createdAt, id: '' };
    for (;;) {
      const page = await transaction.auditLog.findMany({
        where: {
          OR: [
            { createdAt: { gt: rewriteCursor.createdAt } },
            { AND: [{ createdAt: rewriteCursor.createdAt }, { id: { gt: rewriteCursor.id } }] },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: rewriteBatch,
        select: chainRowSelect,
      });
      if (page.length === 0) break;
      for (const row of page as ChainRow[]) {
        const partition = chainPartitionOf(row);
        let previousHash = heads.get(partition);
        if (previousHash === undefined) {
          // No earlier row of this partition changed, so the stored link is the head.
          previousHash = row.previousHash ?? auditLogGenesisHash;
          preHeads[partition] = previousHash;
        }
        const version = row.hashVersion;
        const hash = version === auditHashVersions.v1 ? row.hash : recomputeRowHash(row, previousHash);
        const moved = changedById.has(row.id) || previousHash !== (row.previousHash ?? '') || hash !== row.hash;
        if (moved) {
          await transaction.auditLog.update({ where: { id: row.id }, data: { previousHash, hash } });
          touched.add(partition);
        } else if (touched.has(partition)) {
          // Reached a row that already matches: everything after it in this partition is fine.
          converged.add(partition);
        }
        heads.set(partition, hash);
        lastRowId = row.id;
      }
      rewriteCursor = { createdAt: page[page.length - 1].createdAt, id: page[page.length - 1].id };
      if (page.length < rewriteBatch) break;
      if (touched.size > 0 && [...touched].every((partition) => converged.has(partition))) break;
    }

    const postHeads: AuditChainHeads = Object.fromEntries([...heads.entries()]);
    const epochEntries: AuditChainEpochEntryInput[] = changed.map((entry, ordinal) => ({
      rowId: entry.rowId,
      ordinal,
      previousHash: entry.previousHash,
      previousRowHash: entry.previousRowHash,
      hashVersion: entry.hashVersion,
      previousRedactedAt: entry.previousRedactedAt,
    }));
    const epoch = await insertAuditChainEpoch(transaction as never, {
      kind: auditChainEpochKinds.redaction,
      erasureId: input.erasureId,
      actorUserId: input.actorUserId,
      redactedCount: redacted,
      sealedCount: sealed,
      preHeads,
      postHeads,
      firstRowId: firstRow.id,
      lastRowId,
      entries: epochEntries,
    });

    await appendAuditLog(transaction as never, {
      action: auditLogActions.auditRedacted,
      entityType: auditLogEntityTypes.privacyErasure,
      entityId: input.erasureId,
      metadata: {
        redacted,
        sealed,
        epochId: epoch.id,
        epochSequence: epoch.sequence,
        preHeadsDigest: auditChainHeadsDigest(preHeads),
        postHeadsDigest: auditChainHeadsDigest(postHeads),
      },
      actorUserId: input.actorUserId,
    });
    return { redacted, sealed, epochId: epoch.id, epochSequence: epoch.sequence };
  }, { timeout: 120_000 });
}
