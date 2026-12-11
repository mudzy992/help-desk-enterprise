import type { TFunction } from "i18next";
import {
  ticketPriorityTranslationKey,
  ticketSeverityTranslationKey,
  ticketStatusTranslationKey,
  type TicketPriorityTranslationKey,
  type TicketSeverityTranslationKey,
  type TicketStatusTranslationKey,
} from "@/lib/tickets/ticket-constants";
import {
  isActivityMessage,
  messageActivityKind,
  parseSystemEventBody,
  systemEventKind,
  systemEventTextKey,
  type TicketActivityKind,
} from "@/lib/tickets/ticket-system-events";
import {
  changeLogActorLabel,
  type ChangeLogActorLabelKeys,
} from "@/lib/change-log/change-log-actor-label";
import type { TicketMessageResponse } from "@/services/tickets-collaboration-api";
import type {
  TicketHistoryChange,
  TicketHistoryEntry,
  TicketPublicActivityEntry,
} from "@/services/tickets-context-api";

export type TicketActivityItem = {
  readonly id: string;
  readonly at: string;
  readonly kind: TicketActivityKind;
  readonly actor: string;
  readonly text: string;
  readonly note: string | null;
};

type TicketHistoryLabelKey =
  TicketPriorityTranslationKey | TicketSeverityTranslationKey | TicketStatusTranslationKey;

const historyValueKeyByField: Partial<
  Record<TicketHistoryChange["field"], (value: string) => TicketHistoryLabelKey | null>
> = {
  status: ticketStatusTranslationKey,
  priority: ticketPriorityTranslationKey,
  impact: ticketSeverityTranslationKey,
  urgency: ticketSeverityTranslationKey,
};

/** The person behind an event, never a raw identifier. */
export function resolveActivityActor(
  authorUserId: string | null,
  authorNames: ReadonlyMap<string, string>,
  t: TFunction,
): string {
  if (authorUserId === null) {
    return t("tickets.activity.system");
  }
  return authorNames.get(authorUserId) ?? t("tickets.detail.unknownUser");
}

export function describeMessageActivity(
  message: TicketMessageResponse,
  authorNames: ReadonlyMap<string, string>,
  t: TFunction,
): TicketActivityItem {
  const actor = resolveActivityActor(message.authorUserId, authorNames, t);
  if (message.type === "APPROVAL_DECISION") {
    return {
      id: message.id,
      at: message.createdAt,
      kind: "approval",
      actor,
      text: t("tickets.activity.approvalDecision"),
      note: message.body.trim().length > 0 ? message.body : null,
    };
  }
  const { action, detail } = parseSystemEventBody(message.body);
  const merge = describeMergeOrPriorityEvent(action, detail, t);
  if (merge !== null) {
    return {
      id: message.id,
      at: message.createdAt,
      kind: messageActivityKind(message),
      actor,
      text: merge.text,
      note: merge.note,
    };
  }
  return {
    id: message.id,
    at: message.createdAt,
    kind: messageActivityKind(message),
    actor,
    text: describeEventText(
      action,
      // A forward event carries its TicketForwardEvent id, not a user id.
      detail === null || action === "ticket_forwarded"
        ? null
        : (authorNames.get(detail) ?? t("tickets.detail.unknownUser")),
      t,
    ),
    note: null,
  };
}

export {
  describeMergeOrPriorityEvent,
  findLastPriorityOverride,
} from "@/lib/tickets/describe-ticket-event-details";
import { describeMergeOrPriorityEvent } from "@/lib/tickets/describe-ticket-event-details";

/** Event text; an assignment names who the ticket was assigned to. */
function describeEventText(action: string, targetName: string | null, t: TFunction): string {
  if (action === "ticket_assigned" && targetName !== null) {
    return t("tickets.activity.assignedTo", { name: targetName });
  }
  return t(systemEventTextKey(action));
}

/** An entry from the requester-safe activity endpoint. */
export function describePublicActivity(
  entry: TicketPublicActivityEntry,
  t: TFunction,
): TicketActivityItem {
  return {
    id: entry.id,
    at: entry.createdAt,
    kind: systemEventKind(entry.action),
    actor: entry.actorName ?? t("tickets.activity.system"),
    text: describeEventText(entry.action, entry.targetName, t),
    note: null,
  };
}

function formatHistoryValue(
  field: TicketHistoryChange["field"],
  value: string | null,
  t: TFunction,
): string {
  if (value === null) {
    return "—";
  }
  const key = historyValueKeyByField[field]?.(value);
  return key === undefined || key === null ? value : t(key);
}

function describeHistoryChange(change: TicketHistoryChange, t: TFunction): string {
  return t(`tickets.activity.history.${change.field}`, {
    from: formatHistoryValue(change.field, change.from, t),
    to: formatHistoryValue(change.field, change.to, t),
  });
}

const historyActorLabelKeys: ChangeLogActorLabelKeys = {
  system: "tickets.activity.system",
  deleted: "tickets.activity.deletedActor",
  deletedWithName: "tickets.activity.deletedActorWithName",
  erased: "tickets.activity.erasedActor",
  unknown: "tickets.activity.unknownActor",
  unknownWithName: "tickets.activity.unknownActorWithName",
  nameless: "tickets.activity.namelessActor",
};

export function describeHistoryActivity(
  entry: TicketHistoryEntry,
  t: TFunction,
): TicketActivityItem {
  return {
    id: `history-${entry.id}`,
    at: entry.createdAt,
    kind: entry.changes.some(
      (change) => change.field === "assignedUser" || change.field === "assignedGroup",
    )
      ? "assign"
      : "status",
    // W3.82 (`BA-clog-18`): "no name" used to mean "System". It means three
    // things, and the row says which one.
    actor: changeLogActorLabel(
      {
        actorType: entry.actorType,
        actorDisplayName: entry.actorName,
        actorDeleted: entry.actorDeleted,
        actorLabelErased: entry.actorLabelErased,
      },
      historyActorLabelKeys,
      t,
    ),
    text: entry.changes.map((change) => describeHistoryChange(change, t)).join("; "),
    note: null,
  };
}

/** System events and field edits merged into one newest-first timeline. */
export function buildActivityTimeline(input: {
  readonly messages: readonly TicketMessageResponse[];
  readonly history: readonly TicketHistoryEntry[];
  readonly publicEntries?: readonly TicketPublicActivityEntry[];
  readonly authorNames: ReadonlyMap<string, string>;
  readonly t: TFunction;
}): readonly TicketActivityItem[] {
  const items = [
    ...(input.publicEntries ?? []).map((entry) => describePublicActivity(entry, input.t)),
    ...input.messages
      .filter(isActivityMessage)
      .map((message) => describeMessageActivity(message, input.authorNames, input.t)),
    ...input.history.map((entry) => describeHistoryActivity(entry, input.t)),
  ];
  return items.sort((left, right) => right.at.localeCompare(left.at));
}
