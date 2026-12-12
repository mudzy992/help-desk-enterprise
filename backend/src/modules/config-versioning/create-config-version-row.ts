import type { Prisma } from '../../generated/prisma/client';
import type { ConfigVersionStatus } from '../../generated/prisma/enums';
import { rawQueryOf } from '../../common/database/raw-query';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { assertConfigSnapshotWithinBudget } from './config-snapshot-integrity';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigSnapshot } from './config-versioning.types';

/**
 * W3.32 (`BA-config-versioning-08`): a version number is allocated **inside** the
 * transaction that inserts the row.
 *
 * It used to be `SELECT max(version) + 1` and then an insert. Two callers - two
 * administrators, or one administrator and an import worker - read the same maximum
 * and both tried to store `n`. The `version` column is `@unique`, so the loser got a
 * raw Prisma `P2002` and the endpoint answered 500: no corruption, but a legitimate
 * action that fails opaque and retries nowhere.
 *
 * Now the number is chosen under a transaction-scoped advisory lock, with the insert
 * in the same transaction, so two creators queue instead of colliding. The unique
 * index stays as the last line for a writer that never takes the lock, and the
 * wrapper retries that case instead of surfacing it.
 *
 * **Lock order** (`W3.27` activation -> here -> settings): the activation lock is
 * taken before this one, never after, so a rollback that creates its row inside the
 * activation transaction cannot deadlock against a plain create.
 */
export const configVersionNumberLockKey = 'config-versioning:version-number';

/** How many times the wrapper retries a lost race before it stops trying. */
const versionNumberAttempts = 3;

export type CreatedConfigVersion = {
  readonly id: string;
  readonly version: number;
};

export async function createConfigVersionRow(
  transaction: Prisma.TransactionClient,
  input: {
    readonly snapshot: ConfigSnapshot;
    readonly releaseNotes: string | null;
    readonly createdByUserId: string | null;
    /** `VALIDATED` only for a rollback row, which is born ready to be activated. */
    readonly status?: ConfigVersionStatus;
    /** Import provenance (`Paket 2.9`); null for locally captured versions. */
    readonly importMeta?: Prisma.InputJsonValue | null;
    /**
     * W3.92 (`BA-config-versioning-19`): a step that must be stored **with** the row or
     * not at all - the audit entry that says who created this version. It runs inside
     * this transaction, after the insert, so a crash cannot leave an unaudited version
     * behind and a retried race re-runs it instead of duplicating it.
     */
    readonly withinTransaction?: (
      transaction: Prisma.TransactionClient,
      created: CreatedConfigVersion,
    ) => Promise<void>;
  },
): Promise<CreatedConfigVersion> {
  // W3.67 (`BA-config-versioning-15`): the size budget is enforced before the row
  // exists, and the fingerprint is written in the same statement as the snapshot, so a
  // version can never be stored without the hash that describes it.
  const integrity = assertConfigSnapshotWithinBudget(input.snapshot);
  const query = rawQueryOf(transaction);
  if (query !== null) {
    // Same `::text` cast as the activation lock: `pg_advisory_xact_lock` returns
    // `void`, and Prisma's raw deserializer refuses a column it cannot type.
    await query`SELECT pg_advisory_xact_lock(hashtext(${configVersionNumberLockKey}))::text AS "lock"`;
  }
  const latest = await transaction.configVersion.findFirst({
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const record = await transaction.configVersion.create({
    data: {
      version: (latest?.version ?? 0) + 1,
      status: input.status ?? 'DRAFT',
      snapshot: input.snapshot as unknown as Prisma.InputJsonValue,
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
      releaseNotes: input.releaseNotes,
      createdByUserId: input.createdByUserId,
      ...(input.importMeta === undefined || input.importMeta === null
        ? {}
        : { importMeta: input.importMeta }),
    },
    select: { id: true, version: true },
  });
  const created = { id: record.id, version: record.version };
  if (input.withinTransaction !== undefined) {
    await input.withinTransaction(transaction, created);
  }
  return created;
}

/**
 * Opens the transaction and retries a lost race. The retry exists for the writer
 * that does **not** take the lock (an older deployment mid-rollout, a manual insert):
 * it collides on the unique index, and the honest answer is a second attempt with a
 * fresh number, not a 500. A third collision means something is holding numbers
 * outside this code, so it stops and says `CONFIG_STALE` with the reason.
 */
export async function createConfigVersion(
  prisma: PrismaService,
  input: {
    readonly snapshot: ConfigSnapshot;
    readonly releaseNotes: string | null;
    readonly createdByUserId: string | null;
    readonly status?: ConfigVersionStatus;
    readonly importMeta?: Prisma.InputJsonValue | null;
    readonly withinTransaction?: (
      transaction: Prisma.TransactionClient,
      created: CreatedConfigVersion,
    ) => Promise<void>;
  },
): Promise<CreatedConfigVersion> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction((transaction) =>
        createConfigVersionRow(transaction, input),
      );
    } catch (error) {
      if (!isVersionNumberConflict(error) || attempt >= versionNumberAttempts) {
        if (isVersionNumberConflict(error)) {
          throw new ConfigVersioningError(
            configVersioningErrorCodes.stale,
            undefined,
            { reason: 'version-number-conflict', attempts: attempt },
          );
        }
        throw error;
      }
    }
  }
}

/** `P2002` on the `version` column and nothing else. */
export function isVersionNumberConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  if (code !== 'P2002') return false;
  const target = (error as { readonly meta?: { readonly target?: unknown } }).meta
    ?.target;
  if (target === undefined) return true;
  const fields = Array.isArray(target) ? target.map(String) : [String(target)];
  return fields.some((field) => field.includes('version'));
}
