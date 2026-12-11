import { PrismaService } from "../../common/prisma/prisma.service";
import { describeChangeLogActor } from "./change-log-actor";
import {
  changeLogErrorCodes,
  changeLogListLimits,
} from "./change-log.constants";
import { ChangeLogError } from "./change-log.error";
import type { ChangeLogDiffPayload } from "./change-log.types";
import {
  parsePersistedChangeLogDiff,
  type ChangeLogDiffReadStatus,
} from "./parse-persisted-change-log-diff";
import { changeLogNewestFirst } from "./change-log-order";

export type ChangeLogListEntry = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  /** Live link; `onDelete: SetNull` clears it when the account is deleted. */
  readonly actorUserId: string | null;
  /**
   * W3.73 (`BA-clog-09`): the name **at the time of the change**, not the current
   * one. For rows written before the snapshot existed this falls back to the live
   * name (nothing better exists), and `actorType` says `unknown` so a caller can
   * tell the two apart.
   */
  readonly actorDisplayName: string | null;
  readonly actorType: "system" | "user" | "unknown";
  /** Stable actor id: survives the account, unlike `actorUserId`. */
  readonly actorSubject: string | null;
  /** The account is gone; the row still says who it was. */
  readonly actorDeleted: boolean;
  /** The label was replaced by an erasure; the subject still identifies the actor. */
  readonly actorLabelErased: boolean;
  readonly createdAt: string;
  /**
   * W3.75 (`BA-clog-11`): `null` when the row cannot be interpreted — a diff
   * written by a newer build, or one whose JSON does not match any version this
   * build reads. An empty `changes` list is a statement ("nothing changed") and
   * is therefore not used to represent "cannot read it".
   */
  readonly diff: ChangeLogDiffPayload | null;
  /** Which rules the row was read under, and what had to be dropped. */
  readonly diffStatus: ChangeLogDiffReadStatus;
  /**
   * W3.76 (`BA-clog-12`): why the content was removed, for a `sealed` row. The
   * reader can then say "removed by retention" instead of "cannot be read" — two
   * different facts that used to look identical.
   */
  readonly diffSealedReason: string | null;
  /** The version recorded in the row; `null` for rows written before it existed. */
  readonly diffVersion: number | null;
  readonly diffDroppedEntries: number;
  /**
   * W3.78 (`BA-clog-14`): the row's place in the total order, as a decimal string —
   * a `BIGINT` above 2^53 would lose precision as a JSON number. `null` for rows
   * written before the sequence existed: they are not given an invented one.
   */
  readonly sequence: string | null;
  /**
   * W3.78: the request that wrote this row, so a change can be matched to the
   * access log line that authorized it, and the cause it names. Both are `null`
   * when the writer had none — which is a fact, not a gap to fill in.
   */
  readonly requestId: string | null;
  readonly causationId: string | null;
  /**
   * W3.58 (`BA-settings-08`): **which subject** the causing row was about, when
   * this row names one. For a dependency reset that is the setting key whose
   * switch-off reset this one — so "who turned this off, and why" is answered by
   * the row itself instead of by a second query the reader has to know to make.
   *
   * `batchId` is the logical change the row belongs to. A reset child and the
   * entry that caused it share it, which is what makes "everything that changed in
   * this one save" a single filter. `null` on rows that have no cause and no batch
   * (every ordinary write): a value here would be an invented link.
   */
  readonly causedBy: string | null;
  readonly batchId: string | null;
};

/** What a read needs to know about the row a `causationId` points at. */
type CausationRow = {
  readonly id: string;
  readonly entityId: string;
  readonly diff: unknown;
};

export type ChangeLogPage = {
  readonly items: readonly ChangeLogListEntry[];
  readonly total: number;
  readonly hasMore: boolean;
};

/**
 * W3.74 (`BA-clog-10`): what a caller has to name to read history at all.
 *
 * `entityId`/`entityIds` read one subject's history; `scopePairs` reads the
 * history the caller is assigned to (routing, SLA). A query that names none of
 * them is refused before it reaches the database, because that is the shape that
 * loads the whole table — unless the caller states that it has authorized a
 * domain-wide read (`authorizedDomainRead`).
 *
 * That flag is not a convenience. The routing change log genuinely lists every
 * rule's history for an administrator, and authorization happens in the caller
 * (`ensureReadAccess` + an unrestricted scope resolving to `null`). Making it
 * explicit means a forgotten or copy-pasted query cannot page the whole table by
 * accident: "I checked, and this viewer may read the domain" is a sentence
 * somebody had to write.
 */
export type ChangeLogListQuery = {
  readonly entityType: string;
  readonly entityId?: string;
  readonly entityIds?: readonly string[];
  readonly scopePairs?: readonly {
    readonly originUnitId: string;
    readonly serviceId: string | null;
  }[];
  /**
   * The caller authorized a read across subjects (e.g. an administrator listing
   * routing history). Still one bounded page, never an unbounded scan.
   */
  readonly authorizedDomainRead?: boolean;
  /** W3.74: only these reasons, filtered in SQL instead of in memory afterwards. */
  readonly reasons?: readonly string[];
  /** W3.74: inclusive window on `createdAt`; one side is enough. */
  readonly occurredAtOrAfter?: Date;
  readonly occurredAtOrBefore?: Date;
  readonly take: number;
  readonly cursor?: { readonly createdAt: Date; readonly id: string };
};

/**
 * Refuses a query that is not a page, before any SQL is sent.
 *
 * Exported because the rules are the contract: a caller may check its own input
 * first and get the same answer the helper would give.
 */
export function assertChangeLogListQuery(input: ChangeLogListQuery): void {
  /*
    An explicitly empty list (`entityIds: []`, `scopePairs: []`) is a named scope
    that matches nothing — the database answers zero rows and that is the correct
    answer. Only a query that names *no* scope at all is refused.
  */
  const scoped =
    (typeof input.entityId === "string" && input.entityId.length > 0) ||
    input.entityIds !== undefined ||
    input.scopePairs !== undefined ||
    input.authorizedDomainRead === true;
  if (input.entityType.trim().length === 0 || !scoped) {
    throw new ChangeLogError(
      changeLogErrorCodes.listScopeRequired,
      'a change log read must name an entity or a scope; "all history" is not a page',
    );
  }
  if (
    !Number.isInteger(input.take) ||
    input.take < 1 ||
    input.take > changeLogListLimits.maximumTake
  ) {
    throw new ChangeLogError(
      changeLogErrorCodes.listTakeInvalid,
      `a change log page takes 1..${changeLogListLimits.maximumTake} rows, got ${input.take}`,
    );
  }
  if (
    input.occurredAtOrAfter !== undefined &&
    input.occurredAtOrBefore !== undefined &&
    input.occurredAtOrAfter.getTime() > input.occurredAtOrBefore.getTime()
  ) {
    throw new ChangeLogError(
      changeLogErrorCodes.listRangeInvalid,
      "the change log window ends before it starts",
    );
  }
}

export async function listChangeLogPage(
  prisma: PrismaService,
  input: ChangeLogListQuery,
): Promise<ChangeLogPage> {
  assertChangeLogListQuery(input);
  const entityWhere = {
    entityType: input.entityType,
    ...(input.entityId === undefined ? {} : { entityId: input.entityId }),
    ...(input.entityIds === undefined
      ? {}
      : { entityId: { in: [...input.entityIds] } }),
    ...(input.reasons === undefined || input.reasons.length === 0
      ? {}
      : { reason: { in: [...input.reasons] } }),
    ...(input.occurredAtOrAfter === undefined &&
    input.occurredAtOrBefore === undefined
      ? {}
      : {
          createdAt: {
            ...(input.occurredAtOrAfter === undefined
              ? {}
              : { gte: input.occurredAtOrAfter }),
            ...(input.occurredAtOrBefore === undefined
              ? {}
              : { lte: input.occurredAtOrBefore }),
          },
        }),
  };
  const baseWhere =
    input.scopePairs === undefined
      ? entityWhere
      : {
          AND: [
            entityWhere,
            {
              OR: input.scopePairs.map((pair) => ({
                scopeOriginUnitId: pair.originUnitId,
                ...(pair.serviceId === null
                  ? {}
                  : { scopeServiceId: pair.serviceId }),
              })),
            },
          ],
        };
  const pageWhere =
    input.cursor === undefined
      ? baseWhere
      : {
          AND: [
            baseWhere,
            {
              OR: [
                { createdAt: { lt: input.cursor.createdAt } },
                {
                  createdAt: input.cursor.createdAt,
                  id: { lt: input.cursor.id },
                },
              ],
            },
          ],
        };
  const [total, entries] = await Promise.all([
    prisma.changeLog.count({ where: baseWhere }),
    prisma.changeLog.findMany({
      where: pageWhere,
      orderBy: changeLogNewestFirst(),
      take: input.take + 1,
      include: { actor: { select: { displayName: true } } },
    }),
  ]);
  const page = entries.slice(0, input.take);
  /*
    W3.58: one extra read for the whole page, not one per row. Only ids that some
    row names are fetched; a page of ordinary writes costs no query at all.
  */
  const causationIds = [
    ...new Set(
      page
        .map((entry) => entry.causationId ?? null)
        .filter((id): id is string => id !== null),
    ),
  ];
  const causes: ReadonlyMap<string, CausationRow> =
    causationIds.length === 0
      ? new Map()
      : new Map(
          (
            await prisma.changeLog.findMany({
              where: { id: { in: causationIds } },
              select: { id: true, entityId: true, diff: true },
            })
          ).map((row) => [row.id, row] as const),
        );
  return {
    items: page.map((entry) =>
      toChangeLogListEntry(entry, causes.get(entry.causationId ?? "")),
    ),
    total,
    hasMore: entries.length > input.take,
  };
}

function toChangeLogListEntry(
  entry: {
    readonly id: string;
    readonly entityType: string;
    readonly entityId: string;
    readonly reason: string;
    readonly actorUserId: string | null;
    readonly actorType: string | null;
    readonly actorSubject: string | null;
    readonly actorLabel: string | null;
    readonly actor: { readonly displayName: string } | null;
    readonly createdAt: Date;
    readonly diff: unknown;
    readonly sequence?: bigint | null;
    readonly requestId?: string | null;
    readonly causationId?: string | null;
  },
  cause?: CausationRow,
): ChangeLogListEntry {
  /*
    W3.73 (`BA-clog-09`): the snapshot wins. The join is still here for rows
    written before it existed, and the description says `unknown` for those
    instead of pretending the live name is the name at the time.
  */
  const actor = describeChangeLogActor({
    actorUserId: entry.actorUserId,
    actorType: entry.actorType ?? null,
    actorSubject: entry.actorSubject ?? null,
    actorLabel: entry.actorLabel ?? null,
    liveDisplayName: entry.actor?.displayName ?? null,
  });
  const diff = parsePersistedChangeLogDiff(entry.diff, {
    entityType: entry.entityType,
    entityId: entry.entityId,
  });
  return {
    id: entry.id,
    entityType: entry.entityType,
    entityId: entry.entityId,
    reason: entry.reason,
    actorUserId: entry.actorUserId,
    actorDisplayName: actor.label,
    actorType: actor.type,
    actorSubject: actor.subject,
    actorDeleted: actor.deleted,
    actorLabelErased: actor.erased,
    createdAt: entry.createdAt.toISOString(),
    diff: diff.diff,
    diffStatus: diff.status,
    diffSealedReason: diff.sealedReason,
    diffVersion: diff.version,
    diffDroppedEntries: diff.droppedEntries,
    sequence:
      entry.sequence === null || entry.sequence === undefined
        ? null
        : entry.sequence.toString(),
    requestId: entry.requestId ?? null,
    causationId: entry.causationId ?? null,
    causedBy: cause?.entityId ?? null,
    // W3.58: the batch is written into the row's own diff (`after.batchId`), and
    // a child inherits its parent's by naming that parent as its cause — so one
    // lookup covers both spellings without duplicating the value in a column.
    batchId:
      readSettingsBatchId(entry.diff) ?? readSettingsBatchId(cause?.diff),
  };
}

/** `after.batchId`, when the row is a settings entry that carries one. */
function readSettingsBatchId(diff: unknown): string | null {
  if (diff === null || typeof diff !== "object") return null;
  const after = (diff as { readonly after?: unknown }).after;
  if (after === null || typeof after !== "object") return null;
  const batchId = (after as { readonly batchId?: unknown }).batchId;
  return typeof batchId === "string" && batchId.length > 0 ? batchId : null;
}
