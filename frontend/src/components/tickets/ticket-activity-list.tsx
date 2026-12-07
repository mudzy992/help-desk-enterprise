import { Check, Clock3, GitBranch, ShieldAlert, Timer } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Card, CardHeader } from "@/components/ui/card";
import { TicketErrorState } from "@/components/tickets/ticket-feedback-states";
import type { TicketErrorKey } from "@/lib/tickets/map-ticket-error";
import { EmptyState } from "@/components/ui/empty-state";
import {
  buildActivityTimeline,
  type TicketActivityItem,
} from "@/lib/tickets/describe-ticket-activity";
import { formatTicketTimestamp } from "@/lib/tickets/ticket-display";
import type { TicketActivityKind } from "@/lib/tickets/ticket-system-events";
import { cn } from "@/lib/utils";
import type { TicketMessageResponse } from "@/services/tickets-collaboration-api";
import type { TicketHistoryEntry, TicketPublicActivityEntry } from "@/services/tickets-context-api";

const kindChipClass: Readonly<Record<TicketActivityKind, string>> = {
  sla: "border-warning/30 bg-warning/10 text-warning",
  routing: "border-info/30 bg-info/10 text-info",
  status: "border-primary/30 bg-primary/10 text-link",
  assign: "border-primary/30 bg-primary/10 text-link",
  approval: "border-success/30 bg-success/10 text-ok",
  security: "border-danger/30 bg-danger/10 text-danger",
  edit: "border-border bg-elevated text-muted-foreground",
};

function ActivityIcon({ kind }: { readonly kind: TicketActivityKind }) {
  const size = 12;
  switch (kind) {
    case "sla":
      return <Timer size={size} aria-hidden="true" />;
    case "routing":
      return <GitBranch size={size} aria-hidden="true" />;
    case "approval":
      return <Check size={size} aria-hidden="true" />;
    case "security":
      return <ShieldAlert size={size} aria-hidden="true" />;
    default:
      return <Clock3 size={size} aria-hidden="true" />;
  }
}

interface TicketActivityListProperties {
  readonly messages: readonly TicketMessageResponse[];
  readonly history: readonly TicketHistoryEntry[];
  readonly publicEntries: readonly TicketPublicActivityEntry[];
  /** W3.74: older edits exist than this page contains. */
  readonly historyTruncated?: boolean;
  readonly isStaff: boolean;
  readonly authorNames: ReadonlyMap<string, string>;
  readonly errorKey?: TicketErrorKey | null;
  readonly onRetry?: () => void;
}

export function TicketActivityList({
  messages,
  history,
  publicEntries,
  historyTruncated = false,
  isStaff,
  authorNames,
  errorKey = null,
  onRetry,
}: TicketActivityListProperties) {
  const { t, i18n } = useTranslation();
  const items = useMemo(
    () =>
      buildActivityTimeline({
        messages: isStaff ? messages : [],
        history: isStaff ? history : [],
        publicEntries: isStaff ? [] : publicEntries,
        authorNames,
        t,
      }),
    [messages, history, publicEntries, isStaff, authorNames, t],
  );
  return (
    <Card>
      <CardHeader
        title={t("tickets.activity.title")}
        subtitle={t(isStaff ? "tickets.activity.subtitle" : "tickets.activity.subtitlePublic")}
      />
      {errorKey !== null ? (
        <div className="px-4 py-3">
          <TicketErrorState errorKey={errorKey} onRetry={onRetry} />
        </div>
      ) : items.length === 0 ? (
        <div className="px-4 py-3">
          <EmptyState
            title={t("tickets.activity.emptyTitle")}
            body={t("tickets.activity.emptyBody")}
          />
        </div>
      ) : (
        <>
          <ul className="fade-in divide-y divide-border/50">
            {items.map((item) => (
              <ActivityRow key={item.id} item={item} locale={i18n.language} />
            ))}
          </ul>
          {/*
            W3.74 (`BA-clog-10`): the panel reads a bounded page. Saying so is the
            difference between "this is the history" and "this is part of it".
          */}
          {isStaff && historyTruncated ? (
            <p
              className="border-t border-border/50 px-4 py-2 text-[11.5px] text-muted-foreground"
              data-testid="ticket-history-truncated"
            >
              {t("tickets.activity.historyTruncated")}
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

function ActivityRow({
  item,
  locale,
}: {
  readonly item: TicketActivityItem;
  readonly locale: string;
}) {
  return (
    <li className="flex items-start gap-3 px-4 py-3 transition-colors duration-150 hover:bg-surface-hover">
      <span
        className={cn(
          "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border",
          kindChipClass[item.kind],
        )}
      >
        <ActivityIcon kind={item.kind} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] leading-5 text-foreground/90">
          <span className="font-medium text-foreground">{item.actor}</span>{" "}
          <span className="text-muted-foreground">·</span> {item.text}
        </p>
        {item.note !== null ? (
          <p className="mt-0.5 text-[12px] italic leading-5 text-muted-foreground">{item.note}</p>
        ) : null}
        <p className="tnum mt-1 text-[11px] text-muted-foreground">
          {formatTicketTimestamp(item.at, locale)}
        </p>
      </div>
    </li>
  );
}
