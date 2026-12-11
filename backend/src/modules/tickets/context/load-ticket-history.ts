import { PrismaService } from '../../../common/prisma/prisma.service';
import { AuthorizationContextLoader } from '../../authorization/authorization-context.loader';
import { changeLogEntityTypes } from '../../change-log/change-log.constants';
import type { ChangeLogDiffEntry, JsonValue } from '../../change-log/change-log.types';
import { listChangeLogPage } from '../../change-log/list-change-logs';
import { loadAccessibleTicket } from '../load-accessible-ticket';
import { TicketsError } from '../tickets.error';
import { ticketChangeLogReasons } from '../tickets.constants';
import type { TicketMutationContext } from '../tickets.types';
import type {
  TicketHistoryChange,
  TicketHistoryEntry,
  TicketHistoryField,
  TicketHistoryResponse,
} from './context.types';
import { loadGroupRefs, loadPersonRefs } from './load-ticket-people';

/*
  W3.70 (`BA-clog-06`) made the stored path an RFC 6901 JSON Pointer (`/status`).
  This map kept its pre-pointer keys, so every edit written after that change
  matched nothing and the ticket timeline silently lost its entries — a read-path
  defect the bounded-read work (`W3.74`) found while pinning the shape.

  Both spellings are accepted: rows written before W3.70 still carry `status`, and
  those rows are history like any other. The pointer is the only form new rows can
  have, but a legacy row must not disappear because of a delimiter.
*/
const fieldByPointer: Readonly<Record<string, TicketHistoryField>> = {
  '/status': 'status',
  '/priority': 'priority',
  '/impact': 'impact',
  '/urgency': 'urgency',
  '/assignedUserId': 'assignedUser',
  '/assignedGroupId': 'assignedGroup',
};

function fieldOfPath(path: string): TicketHistoryField | undefined {
  const pointer = path.startsWith('/') ? path : `/${path}`;
  return fieldByPointer[pointer];
}

type RawChange = {
  readonly field: TicketHistoryField;
  readonly from: string | null;
  readonly to: string | null;
};

function asText(value: JsonValue): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractChanges(
  changes: readonly ChangeLogDiffEntry[] | undefined,
): readonly RawChange[] {
  if (!Array.isArray(changes)) {
    return [];
  }
  return changes.flatMap((change) => {
    const field = fieldOfPath(change.path);
    if (field === undefined) {
      return [];
    }
    // W3.17 (`BA-clog-01`): `add` has no previous value and `remove` has no new
    // one — reading `undefined` as "absent" keeps an explicit `null` from
    // looking like a cleared field in the ticket timeline.
    return [
      {
        field,
        from: change.op === 'add' ? null : asText(change.before),
        to: change.op === 'remove' ? null : asText(change.after),
      },
    ];
  });
}

/**
 * W3.74 (`BA-clog-10`): how many field edits the history panel answers with.
 *
 * The panel used to read *every* row of the ticket — actor join and full JSON
 * diff included — and then filter in memory, so the request got slower for the
 * lifetime of the ticket. It is now one bounded page, filtered in SQL by reason,
 * and the response says when older edits exist instead of quietly dropping them.
 */
export const ticketHistoryLimits = {
  maximumEntries: 200,
} as const;

/**
 * Field edits (status, priority, impact, urgency, assignee, group) recorded in
 * the ticket change log. Only whitelisted fields leave the server, never the
 * snapshot itself, so titles and descriptions cannot leak through history.
 * Staff only.
 */
export async function loadTicketHistory(
  prisma: PrismaService,
  authorizationContextLoader: AuthorizationContextLoader,
  ticketId: string,
  context: TicketMutationContext,
): Promise<TicketHistoryResponse> {
  const { access } = await loadAccessibleTicket(
    prisma,
    authorizationContextLoader,
    ticketId,
    context,
  );
  if (access.visibility !== 'staff') {
    throw new TicketsError('FORBIDDEN');
  }
  /*
    One page, newest first, filtered by reason in SQL. `total` counts the rows the
    filter matches, so "there are older edits you are not seeing" is answered by
    the same query that answered the page.
  */
  const page = await listChangeLogPage(prisma, {
    entityType: changeLogEntityTypes.ticket,
    entityId: ticketId,
    reasons: [ticketChangeLogReasons.update],
    take: ticketHistoryLimits.maximumEntries,
  });
  const truncated = page.total > page.items.length;
  const edits = [...page.items]
    .reverse()
    .map((entry) => ({ entry, changes: extractChanges(entry.diff?.changes) }))
    .filter((item) => item.changes.length > 0);
  const userIds = new Set<string>();
  const groupIds = new Set<string>();
  for (const { changes } of edits) {
    for (const change of changes) {
      const target =
        change.field === 'assignedUser'
          ? userIds
          : change.field === 'assignedGroup'
            ? groupIds
            : null;
      for (const value of [change.from, change.to]) {
        if (target !== null && value !== null) {
          target.add(value);
        }
      }
    }
  }
  const [users, groups] = await Promise.all([
    loadPersonRefs(prisma, [...userIds]),
    loadGroupRefs(prisma, [...groupIds]),
  ]);
  const userNames = new Map(users.map((user) => [user.id, user.displayName]));
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const resolve = (field: TicketHistoryField, value: string | null) => {
    if (value === null) {
      return null;
    }
    if (field === 'assignedUser') {
      return userNames.get(value) ?? null;
    }
    if (field === 'assignedGroup') {
      return groupNames.get(value) ?? null;
    }
    return value;
  };
  return {
    items: edits.map(({ entry, changes }) => ({
      id: entry.id,
      createdAt: entry.createdAt,
      actorUserId: entry.actorUserId,
      actorName: entry.actorDisplayName,
      // W3.82: the kind travels with the row; the panel no longer guesses it from
      // a null name.
      actorType: entry.actorType,
      actorDeleted: entry.actorDeleted,
      actorLabelErased: entry.actorLabelErased,
      actorSubject: entry.actorSubject,
      changes: changes.map(
        (change): TicketHistoryChange => ({
          field: change.field,
          from: resolve(change.field, change.from),
          to: resolve(change.field, change.to),
        }),
      ),
    })),
    truncated,
  };
}
