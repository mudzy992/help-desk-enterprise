import { PrismaService } from '../../common/prisma/prisma.service';
import { describeChangeLogActor } from './change-log-actor';
import { changeLogActions } from './change-log.constants';
import type { ChangeLogDiffPayload } from './change-log.types';
import { readChangeLogDiffEntries } from './read-change-log-diff-entry';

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
  readonly actorType: 'system' | 'user' | 'unknown';
  /** Stable actor id: survives the account, unlike `actorUserId`. */
  readonly actorSubject: string | null;
  /** The account is gone; the row still says who it was. */
  readonly actorDeleted: boolean;
  /** The label was replaced by an erasure; the subject still identifies the actor. */
  readonly actorLabelErased: boolean;
  readonly createdAt: string;
  readonly diff: ChangeLogDiffPayload;
};

export type ChangeLogPage = {
  readonly items: readonly ChangeLogListEntry[];
  readonly total: number;
  readonly hasMore: boolean;
};

export async function listChangeLogPage(
  prisma: PrismaService,
  input: {
    readonly entityType: string;
    readonly entityId?: string;
    readonly entityIds?: readonly string[];
    readonly scopePairs?: readonly {
      readonly originUnitId: string;
      readonly serviceId: string | null;
    }[];
    readonly take: number;
    readonly cursor?: { readonly createdAt: Date; readonly id: string };
  },
): Promise<ChangeLogPage> {
  const entityWhere = {
    entityType: input.entityType,
    ...(input.entityId === undefined ? {} : { entityId: input.entityId }),
    ...(input.entityIds === undefined ? {} : { entityId: { in: [...input.entityIds] } }),
  };
  const baseWhere = input.scopePairs === undefined
    ? entityWhere
    : {
        AND: [
          entityWhere,
          {
            OR: input.scopePairs.map((pair) => ({
              scopeOriginUnitId: pair.originUnitId,
              ...(pair.serviceId === null ? {} : { scopeServiceId: pair.serviceId }),
            })),
          },
        ],
      };
  const pageWhere = input.cursor === undefined
    ? baseWhere
    : {
        AND: [
          baseWhere,
          {
            OR: [
              { createdAt: { lt: input.cursor.createdAt } },
              { createdAt: input.cursor.createdAt, id: { lt: input.cursor.id } },
            ],
          },
        ],
      };
  const [total, entries] = await Promise.all([
    prisma.changeLog.count({ where: baseWhere }),
    prisma.changeLog.findMany({
      where: pageWhere,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.take + 1,
      include: { actor: { select: { displayName: true } } },
    }),
  ]);
  return {
    items: entries.slice(0, input.take).map(toChangeLogListEntry),
    total,
    hasMore: entries.length > input.take,
  };
}

export async function listChangeLogs(
  prisma: PrismaService,
  input: {
    readonly entityType: string;
    readonly entityId?: string;
  },
): Promise<readonly ChangeLogListEntry[]> {
  const entries = await prisma.changeLog.findMany({
    where: {
      entityType: input.entityType,
      ...(input.entityId === undefined ? {} : { entityId: input.entityId }),
    },
    orderBy: { createdAt: 'desc' },
    include: {
      actor: {
        select: { displayName: true },
      },
    },
  });
  return entries.map(toChangeLogListEntry);
}

function toChangeLogListEntry(entry: {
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
}): ChangeLogListEntry {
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
    diff: readChangeLogDiff(entry),
  };
}

/**
 * W3.17 (`BA-clog-01`): every reader gets entries with `op`, including rows
 * written before the op model existed (see `readChangeLogDiffEntry`). Parsing
 * here instead of in each caller keeps the ticket history, routing, SLA and
 * config-version views on one interpretation of the same JSON.
 */
function readChangeLogDiff(entry: {
  readonly entityType: string;
  readonly entityId: string;
  readonly diff: unknown;
}): ChangeLogDiffPayload {
  const diff = entry.diff as Partial<ChangeLogDiffPayload> | null | undefined;
  return {
    action: diff?.action ?? changeLogActions.update,
    resourceType: diff?.resourceType ?? entry.entityType,
    resourceId: diff?.resourceId ?? entry.entityId,
    before: diff?.before ?? null,
    after: diff?.after ?? null,
    changes: readChangeLogDiffEntries(diff?.changes),
    ...(Array.isArray(diff?.redactedPaths)
      ? { redactedPaths: diff.redactedPaths.filter((path) => typeof path === 'string') }
      : {}),
  };
}
