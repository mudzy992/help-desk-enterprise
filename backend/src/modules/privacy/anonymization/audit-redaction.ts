import type { PrismaService } from '../../../common/prisma/prisma.service';
import { appendAuditLog } from '../../audit-log/append-audit-log';
import { auditHashVersions } from '../../audit-log/build-canonical-audit-payload';
import { computeAuditLogHash } from '../../audit-log/compute-audit-log-hash';
import { auditLogActions, auditLogEntityTypes, auditLogMaintenanceLockKey } from '../../audit-log/audit-log.constants';
import type { TextScrubber } from './text-scrubber';

const entriesListed = 2000;
const batch = 500;

export type AuditRedactionResult = { readonly redacted: number; readonly sealed: number };

/**
 * Paket 2.6 (§6.5): audit metadata that names the person is scrubbed and the
 * row is marked `redactedAt`. v2 rows still verify fully (the hash covers the
 * digest); v1 rows become "sealed" (link verified, content not). One
 * `audit.redacted` entry in the same chain lists the ids and original hashes.
 * Ids (`actorUserId`, `entityId`) stay — the person behind them is anonymized.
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
    const entries: { id: string; hash: string; v: number }[] = [];
    let redacted = 0;
    let sealed = 0;
    let cursor = '';
    type ScanRow = { id: string; hash: string; hashVersion: number; metadata: unknown; actorUserId: string | null; entityId: string };
    /*
      The fingerprint clause is only added when there is something to look for: an empty array is a
      useless round-trip through `ANY(...)` and would silently widen the predicate if it ever became
      `LIKE %%`.
    */
    const scan = (fromCursor: string): Promise<ScanRow[]> =>
      fingerprintPatterns.length === 0
        ? transaction.$queryRaw<ScanRow[]>`
            SELECT "id", "hash", "hashVersion", "metadata", "actorUserId", "entityId"
            FROM "AuditLog"
            WHERE "id" > ${fromCursor}
              AND "metadata" IS NOT NULL
              AND (
                "actorUserId" = ${input.userId}
                OR "entityId" = ANY(${entityIds}::text[])
                OR position(${needle} in lower("metadata"::text)) > 0
              )
            ORDER BY "id"
            LIMIT ${batch}`
        : transaction.$queryRaw<ScanRow[]>`
            SELECT "id", "hash", "hashVersion", "metadata", "actorUserId", "entityId"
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
            LIMIT ${batch}`;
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
        redacted += 1;
        if (row.hashVersion === auditHashVersions.v1) sealed += 1;
        if (entries.length < entriesListed) entries.push({ id: row.id, hash: row.hash, v: row.hashVersion });
      }
      cursor = rows[rows.length - 1].id;
      if (rows.length < batch) break;
    }
    if (redacted === 0) return { redacted, sealed };

    const chain = await transaction.auditLog.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const partitionHeads = new Map<string, string>();
    if (chain[0]?.previousHash) partitionHeads.set('global', chain[0].previousHash);
    for (const row of chain) {
      const partition = (row.hashVersion === auditHashVersions.v5 || row.hashVersion === auditHashVersions.v6) ? row.chainPartition : 'global';
      const previousHash = partitionHeads.get(partition) ?? '0'.repeat(64);
      if (row.hashVersion === auditHashVersions.v4 || row.hashVersion === auditHashVersions.v5 || row.hashVersion === auditHashVersions.v6) {
        const hash = computeAuditLogHash({
          previousHash,
          action: row.action,
          entityType: row.entityType,
          entityId: row.entityId,
          metadata: {},
          actorUserId: row.actorUserId,
          requestId: row.requestId,
          organizationalUnitId: row.organizationalUnitId,
          hashAlgorithm: row.hashAlgorithm as 'sha256' | 'sha384' | 'sha512',
          hashVersion: row.hashVersion,
          metadataDigest: row.metadataDigest,
          rowId: row.id,
          createdAt: row.createdAt,
          redactedAt: row.redactedAt,
          ...((row.hashVersion === auditHashVersions.v5 || row.hashVersion === auditHashVersions.v6) ? { chainPartition: partition } : {}),
          ...(row.hashVersion === auditHashVersions.v6 ? { actionSchemaVersion: row.actionSchemaVersion } : {}),
        });
        await transaction.auditLog.update({ where: { id: row.id }, data: { previousHash, hash } });
        partitionHeads.set(partition, hash);
      } else {
        partitionHeads.set(partition, row.hash);
      }
    }
    await appendAuditLog(transaction as never, {
      action: auditLogActions.auditRedacted,
      entityType: auditLogEntityTypes.privacyErasure,
      entityId: input.erasureId,
      metadata: { redacted, sealed, entries, entriesTruncated: redacted > entries.length },
      actorUserId: input.actorUserId,
    });
    return { redacted, sealed };
  }, { timeout: 120_000 });
}
