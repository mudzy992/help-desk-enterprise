import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { tableRowClassName, tableWrapClassName } from "@/components/ui/control";
import { RelativeTime } from "@/components/ui/relative-time";
import { Card, CardHeader } from "@/components/ui/card";
import { changeLogDiffPath, changeLogDiffSides } from "@/lib/change-log/change-log-diff-view";
import {
  changeLogActorLabel,
  type ChangeLogActorLabelKeys,
} from "@/lib/change-log/change-log-actor-label";
import type { RoutingChangeLogEntry } from "@/services/routing-api";
import { ScrollRegion } from "@/components/ui/scroll-region";

/*
  W3.82 (`BA-clog-18`): a deleted account, a scheduler entry and a legacy row are
  three different statements. The keys say which one the row is making.
*/
const actorLabelKeys: ChangeLogActorLabelKeys = {
  system: "routing.changeSystemActor",
  deleted: "routing.changeDeletedActor",
  deletedWithName: "routing.changeDeletedActorWithName",
  erased: "routing.changeErasedActor",
  unknown: "routing.changeUnknownActor",
  unknownWithName: "routing.changeUnknownActorWithName",
  nameless: "routing.changeNamelessActor",
};

interface RoutingChangeLogPanelProperties {
  readonly entries: readonly RoutingChangeLogEntry[];
}

export function RoutingChangeLogPanel({ entries }: RoutingChangeLogPanelProperties) {
  const { t, i18n } = useTranslation();
  if (entries.length === 0) {
    return (
      <EmptyState title={t("routing.changeLogEmptyTitle")} body={t("routing.changeLogEmptyBody")} />
    );
  }
  return (
    <Card>
      <CardHeader title={t("routing.changeLogHeading")} subtitle={t("routing.changeLogSubtitle")} />
      <ul className="divide-y divide-border/50">
        {entries.map((entry) => (
          <li key={entry.id} className="px-4 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                tone={
                  entry.diffStatus === "sealed"
                    ? "neutral"
                    : entry.diff === null
                      ? "danger"
                      : "neutral"
                }
                dot={false}
                className="tnum"
              >
                {entry.diff === null
                  ? `${t(noteFor(entry))} · ${entry.entityType}`
                  : `${entry.diff.action} · ${entry.entityType}`}
              </Badge>
              <span className="text-[11.5px] text-muted-foreground">
                {changeLogActorLabel(entry, actorLabelKeys, t)} ·{" "}
                <RelativeTime value={entry.createdAt} locale={i18n.language} />
              </span>
            </div>
            <p className="mt-1.5 text-[12.5px] italic text-foreground/85">“{entry.reason}”</p>
            <ScrollRegion
              className={`${tableWrapClassName} mt-2 overflow-hidden rounded-lg border border-border`}
            >
              <table className="w-full">
                <thead>
                  <tr className="bg-elevated/60 text-left text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                    <th className="px-3 py-1.5 font-medium">{t("routing.changeField")}</th>
                    <th className="px-3 py-1.5 font-medium">{t("routing.changeBefore")}</th>
                    <th className="px-3 py-1.5 font-medium">{t("routing.changeAfter")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {/*
                    W3.75 (`BA-clog-11`): a diff this build cannot read is not an
                    empty diff. Saying "no changes" would be the quiet lie the
                    cast used to tell; the row says which case it is instead.
                  */}
                  {entry.diff === null ? (
                    <tr className={tableRowClassName}>
                      <td
                        className="px-3 py-1.5 text-[11.5px] italic text-muted-foreground"
                        colSpan={3}
                        data-testid="routing-change-unreadable"
                      >
                        {t(noteFor(entry))}
                      </td>
                    </tr>
                  ) : entry.diff.changes.length === 0 ? (
                    <tr className={tableRowClassName}>
                      <td className="px-3 py-1.5 text-[11.5px] text-muted-foreground" colSpan={3}>
                        {entry.diff.action}
                      </td>
                    </tr>
                  ) : (
                    entry.diff.changes.map((change) => {
                      const sides = changeLogDiffSides(change);
                      return (
                        <tr key={`${entry.id}-${changeLogDiffPath(change)}`}>
                          <td className="px-3 py-1.5 text-[11.5px] text-muted-foreground">
                            {changeLogDiffPath(change)}
                          </td>
                          <td
                            className={
                              sides.before.present
                                ? "px-3 py-1.5 text-[11.5px] text-danger line-through decoration-danger/40 tnum"
                                : "px-3 py-1.5 text-[11.5px] italic text-muted-foreground"
                            }
                          >
                            {sides.before.present
                              ? stringifyChange(sides.before.value)
                              : t("ui.changeLog.notSet")}
                          </td>
                          <td
                            className={
                              sides.after.present
                                ? "px-3 py-1.5 text-[11.5px] text-ok tnum"
                                : "px-3 py-1.5 text-[11.5px] italic text-muted-foreground"
                            }
                          >
                            {sides.after.present
                              ? stringifyChange(sides.after.value)
                              : t("ui.changeLog.removed")}
                          </td>
                        </tr>
                      );
                    })
                  )}
                  {entry.diffDroppedEntries > 0 ? (
                    <tr className={tableRowClassName}>
                      <td
                        className="px-3 py-1.5 text-[11px] italic text-muted-foreground"
                        colSpan={3}
                        data-testid="routing-change-dropped"
                      >
                        {t("ui.changeLog.droppedEntries", { count: entry.diffDroppedEntries })}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </ScrollRegion>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/**
 * `unsupported` and `invalid` are different facts: one row is newer than this
 * build, the other is damaged. The panel repeats the server's distinction instead
 * of collapsing both into "error".
 */
type ChangeLogNoteKey =
  | "ui.changeLog.newerVersion"
  | "ui.changeLog.unreadable"
  | "ui.changeLog.sealedRetention"
  | "ui.changeLog.sealedErasure";

/**
 * W3.76 (`BA-clog-12`): a sealed row is readable — it says *why* there is nothing
 * to show. "Removed by retention" and "I cannot read this row" are different
 * facts, and the panel used to render them identically.
 */
function noteFor(entry: RoutingChangeLogEntry): ChangeLogNoteKey {
  if (entry.diffStatus === "sealed") {
    return entry.diffSealedReason === "erasure"
      ? "ui.changeLog.sealedErasure"
      : "ui.changeLog.sealedRetention";
  }
  return entry.diffStatus === "unsupported"
    ? "ui.changeLog.newerVersion"
    : "ui.changeLog.unreadable";
}

function stringifyChange(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}
