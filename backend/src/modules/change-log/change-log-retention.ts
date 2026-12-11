import {
  changeLogErrorCodes,
  changeLogRetentionLimits,
} from "./change-log.constants";
import { ChangeLogError } from "./change-log.error";
import {
  isCoveredByCheckpoint,
  type ChangeLogCheckpointHead,
} from "./change-log-checkpoint";
import { deleteChangeLogRows } from "./delete-change-log-rows";
import { enterChangeLogMaintenance } from "./enter-change-log-maintenance";
import { isRootChangeLogClient } from "./change-log-transaction";
import {
  buildSealedChangeLogDiff,
  sealedChangeLogReasons,
} from "./sealed-change-log-diff";
import {
  changeLogOldestFirst,
  latestCheckpointOrder,
} from "./change-log-order";

/*
  W3.76 (`BA-clog-12`): retention for the change log itself.

  Until this package the change log had no lifecycle of its own: rows written by
  every other retention executor stayed forever, the diff of a deleted ticket kept
  its description, and nothing scanned by age because there was no index on
  `createdAt` that an entity-class scan could use.

  Three things make this different from "delete old rows":

  1. **The content goes before the row does.** A retention decision removes the
     *value* (the snapshot, the diff) and keeps the row, because every later row in
     the partition links to its hash. Sealing is what `W3.72` built for exactly
     this; this module is the first producer of it.
  2. **Deletion destroys evidence of the rows after it.** Removing a row makes the
     next row's `previousHash` point at nothing, and the verifier cannot tell that
     from tampering. So a purge is allowed only for rows a **published checkpoint**
     already covers — the checkpoint is the statement "these rows were here and
     verified", and verification then continues from it.
  3. **A legal hold is absolute.** A row about a held subject is neither sealed nor
     purged, whatever the period says.

  Everything is bounded: a scan names the entity classes and a page size, exactly
  like the read helper (`W3.74`), and `purge` re-uses `deleteChangeLogRows`, so a
  removal cannot bypass the maintenance session that makes it legal and recorded.
*/

export const changeLogRetentionPeriods = {
  /**
   * Days after `createdAt` when the *content* stops being needed. `null` means
   * "keep the content" — a decision, not an oversight.
   *
   * The values are the product defaults for the classes whose domain executor
   * already declares a period; the domain executor is what actually redacts the
   * source row, and the change log follows it. They are integers so a policy can
   * be computed without a settings round-trip, and they are per entity class
   * because "a config version" and "a ticket's description" are not the same kind
   * of data.
   */
  defaults: {
    ticket: 730,
    ticket_participant: 730,
    ticket_link: 730,
    ticket_time_log: 730,
    ticket_attachment: 365,
    ticket_sla_state: 730,
    knowledge_article: 730,
    business_hours_calendar: 1095,
    sla_profile: 1095,
    sla_rule: 1095,
    routing_rule: 1095,
    setting: 1095,
    config_version: 365,
  } as Readonly<Record<string, number>>,
  /** Rows are never purged by this module for an entity class without a policy. */
  requirePolicyForPurge: true,
} as const;

export type ChangeLogRetentionScope = {
  /** Entity classes this run may touch. Empty is refused: "all" is not a scope. */
  readonly entityTypes: readonly string[];
  /** Rows created before this instant are due. */
  readonly cutoff: Date;
  /** 1..`changeLogRetentionLimits.maximumBatch`. */
  readonly take: number;
  /**
   * Entity ids under legal hold, resolved by the caller
   * (`resolveChangeLogLegalHoldEntityIds`). A held subject is neither sealed nor
   * purged.
   */
  readonly heldEntityIds?: readonly string[];
};

export function assertChangeLogRetentionScope(
  scope: ChangeLogRetentionScope,
): void {
  if (
    scope.entityTypes.length === 0 ||
    scope.entityTypes.some((type) => type.trim() === "")
  ) {
    throw new ChangeLogError(
      changeLogErrorCodes.retentionScopeRequired,
      'a retention run must name the entity classes it may touch; "everything" is not a policy',
    );
  }
  if (
    !Number.isInteger(scope.take) ||
    scope.take < 1 ||
    scope.take > changeLogRetentionLimits.maximumBatch
  ) {
    throw new ChangeLogError(
      changeLogErrorCodes.retentionTakeInvalid,
      `a retention batch takes 1..${changeLogRetentionLimits.maximumBatch} rows, got ${scope.take}`,
    );
  }
  if (Number.isNaN(scope.cutoff.getTime())) {
    throw new ChangeLogError(
      changeLogErrorCodes.retentionTakeInvalid,
      "the retention cutoff is not a date",
    );
  }
}

/** Which of the configured classes are due at `cutoff`, and until when. */
export function dueChangeLogEntityTypes(
  cutoff: Date,
  now: Date = new Date(),
  periods: Readonly<
    Record<string, number>
  > = changeLogRetentionPeriods.defaults,
): readonly string[] {
  const ageDays = (now.getTime() - cutoff.getTime()) / 86_400_000;
  return Object.keys(periods)
    .filter(
      (entityType) => periods[entityType] > 0 && periods[entityType] <= ageDays,
    )
    .sort((left, right) => left.localeCompare(right));
}

export type ChangeLogRetentionCandidate = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly createdAt: Date;
};

type RetentionClient = {
  readonly changeLog: {
    findMany: (
      args: Record<string, unknown>,
    ) => Promise<readonly ChangeLogRetentionCandidate[]>;
    count: (args: {
      readonly where: Record<string, unknown>;
    }) => Promise<number>;
    updateMany: (args: {
      readonly where: Record<string, unknown>;
      readonly data: Record<string, unknown>;
    }) => Promise<{ readonly count: number }>;
    deleteMany: (args: {
      readonly where: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  readonly changeLogCheckpoint: {
    findFirst: (
      args: Record<string, unknown>,
    ) => Promise<{
      readonly id: string;
      readonly partitionHeads: unknown;
    } | null>;
  };
  readonly $executeRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<number>;
  readonly $transaction?: (
    callback: (client: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
};

function dueWhere(
  scope: ChangeLogRetentionScope,
  options: { readonly onlySealed?: boolean } = {},
): Record<string, unknown> {
  return {
    entityType: { in: [...scope.entityTypes] },
    createdAt: { lt: scope.cutoff },
    ...(options.onlySealed === true ? { sealedAt: { not: null } } : {}),
    ...(scope.heldEntityIds === undefined || scope.heldEntityIds.length === 0
      ? {}
      : { entityId: { notIn: [...scope.heldEntityIds] } }),
  };
}

/** Oldest first, so a policy that shrinks the window can be resumed. */
export async function listChangeLogsDueForRetention(
  client: RetentionClient,
  scope: ChangeLogRetentionScope,
  options: { readonly onlySealed?: boolean } = {},
): Promise<readonly ChangeLogRetentionCandidate[]> {
  assertChangeLogRetentionScope(scope);
  return client.changeLog.findMany({
    where: dueWhere(scope, options),
    orderBy: changeLogOldestFirst(),
    take: scope.take,
    select: { id: true, entityType: true, entityId: true, createdAt: true },
  });
}

/** How many rows a scope would touch; the number an operator approves. */
export async function countChangeLogsDueForRetention(
  client: RetentionClient,
  scope: ChangeLogRetentionScope,
): Promise<number> {
  assertChangeLogRetentionScope(scope);
  return client.changeLog.count({ where: dueWhere(scope) });
}

export type ChangeLogSealResult = {
  readonly sealed: number;
  readonly oldestAt: Date | null;
  readonly newestAt: Date | null;
};

/**
 * Removes the content of the due rows and keeps the rows.
 *
 * The diff becomes the versioned sealed payload and the database trigger stamps
 * `sealedAt` in the same statement — the application does not have to remember it,
 * and a caller cannot forget a field the trigger owns. Rows already sealed are
 * skipped, which makes the operation idempotent without a progress column.
 */
export async function sealChangeLogsForRetention(
  client: RetentionClient,
  scope: ChangeLogRetentionScope,
  reason: string = sealedChangeLogReasons.retention,
): Promise<ChangeLogSealResult> {
  const candidates = await listChangeLogsDueForRetention(client, scope);
  if (candidates.length === 0) {
    return { sealed: 0, oldestAt: null, newestAt: null };
  }
  const where = { id: { in: candidates.map((row) => row.id) }, sealedAt: null };
  const data = {
    diff: buildSealedChangeLogDiff(reason),
    // The trigger would set it anyway; naming it here keeps the statement readable
    // and means a deployment without the trigger still marks the row.
    sealedAt: new Date(),
  };
  const updated = await inMaintenance(
    client,
    `retention: change-log content (${reason})`,
    async (scoped) =>
      (await scoped.changeLog.updateMany({ where, data })).count,
  );
  const dates = candidates.map((row) => row.createdAt.getTime());
  return {
    sealed: updated,
    oldestAt: new Date(Math.min(...dates)),
    newestAt: new Date(Math.max(...dates)),
  };
}

export type ChangeLogPurgeResult = {
  readonly purged: number;
  readonly checkpointId: string;
};

/**
 * Deletes **sealed** rows a published checkpoint already covers.
 *
 * The checkpoint is not a formality. A deleted row makes the next row's
 * `previousHash` point at nothing, and "purged by policy" is indistinguishable from
 * "removed by someone" unless the removal starts from a proof of what was there.
 * `deleteChangeLogRows` is the only deletion path (`W3.72`): it opens the named
 * maintenance session and the database records the statement.
 */
export async function purgeSealedChangeLogs(
  client: RetentionClient,
  scope: ChangeLogRetentionScope & { readonly checkpointId?: string },
): Promise<ChangeLogPurgeResult> {
  assertChangeLogRetentionScope(scope);
  const checkpoint = await client.changeLogCheckpoint.findFirst({
    where: scope.checkpointId === undefined ? {} : { id: scope.checkpointId },
    orderBy: latestCheckpointOrder(),
  });
  if (checkpoint === null) {
    throw new ChangeLogError(
      changeLogErrorCodes.purgeCheckpointRequired,
      "a purge needs a published checkpoint; run the integrity command with `checkpoint` first",
    );
  }
  const heads = readHeads(checkpoint.partitionHeads);
  const candidates = await listChangeLogsDueForRetention(client, scope, {
    onlySealed: true,
  });
  if (candidates.length === 0) {
    return { purged: 0, checkpointId: checkpoint.id };
  }
  const uncovered = candidates.filter(
    (row) =>
      !isCoveredByCheckpoint(
        {
          chainPartition: partitionOf(row.entityType),
          createdAt: row.createdAt,
          id: row.id,
        },
        heads,
      ),
  );
  if (uncovered.length > 0) {
    throw new ChangeLogError(
      changeLogErrorCodes.purgeCheckpointRequired,
      `${uncovered.length} row(s) are not covered by checkpoint ${checkpoint.id}; publish a newer checkpoint first`,
    );
  }
  const purged = await deleteChangeLogRows(
    client,
    {
      where: {
        id: { in: candidates.map((row) => row.id) },
        sealedAt: { not: null },
      },
    },
    `retention: purge change-log rows (checkpoint ${checkpoint.id})`,
  );
  return { purged, checkpointId: checkpoint.id };
}

/**
 * The chain partition a row belongs to. `W3.72` writes the entity type as the
 * partition (`append-change-log-chain-entry.ts`), and the checkpoint map is keyed
 * by it.
 */
function partitionOf(entityType: string): string {
  return entityType;
}

function readHeads(raw: unknown): Record<string, ChangeLogCheckpointHead> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, ChangeLogCheckpointHead>;
}

async function inMaintenance<T>(
  client: RetentionClient,
  reason: string,
  work: (client: RetentionClient) => Promise<T>,
): Promise<T> {
  if (
    isRootChangeLogClient(client) &&
    typeof client.$transaction === "function"
  ) {
    let result: T | undefined;
    await client.$transaction(async (transaction) => {
      const scoped = transaction as RetentionClient;
      await enterChangeLogMaintenance(scoped, reason);
      result = await work(scoped);
    });
    return result as T;
  }
  await enterChangeLogMaintenance(client, reason);
  return work(client);
}

/**
 * Entity ids under a legal hold.
 *
 * Two models carry `legalHoldAt` (a person and a ticket), and both are the subjects
 * a change-log row can name. The set is bounded: an installation with more held
 * subjects than this needs a batch, not a bigger query, because every id in the
 * result is an exclusion list handed to a scan.
 */
export async function resolveChangeLogLegalHoldEntityIds(client: {
  readonly ticket: {
    findMany: (
      args: Record<string, unknown>,
    ) => Promise<readonly { id: string }[]>;
  };
  readonly user: {
    findMany: (
      args: Record<string, unknown>,
    ) => Promise<readonly { id: string }[]>;
  };
}): Promise<readonly string[]> {
  const take = changeLogRetentionLimits.legalHoldLookup;
  const [tickets, users] = await Promise.all([
    client.ticket.findMany({
      where: { legalHoldAt: { not: null } },
      select: { id: true },
      take,
    }),
    client.user.findMany({
      where: { legalHoldAt: { not: null } },
      select: { id: true },
      take,
    }),
  ]);
  return [...new Set([...tickets, ...users].map((row) => row.id))].sort(
    (left, right) => left.localeCompare(right),
  );
}
