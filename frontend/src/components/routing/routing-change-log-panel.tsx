import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { tableRowClassName, tableWrapClassName } from "@/components/ui/control";
import { RelativeTime } from "@/components/ui/relative-time";
import { Card, CardHeader } from "@/components/ui/card";
import { changeLogDiffPath, changeLogDiffSides } from "@/lib/change-log/change-log-diff-view";
import type { RoutingChangeLogEntry } from "@/services/routing-api";
import { ScrollRegion } from "@/components/ui/scroll-region";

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
              <Badge tone="neutral" dot={false} className="tnum">
                {entry.diff.action} · {entry.entityType}
              </Badge>
              <span className="text-[11.5px] text-muted-foreground">
                {entry.actorDisplayName ?? t("routing.changeUnknownActor")} ·{" "}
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
                  {entry.diff.changes.length === 0 ? (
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
                </tbody>
              </table>
            </ScrollRegion>
          </li>
        ))}
      </ul>
    </Card>
  );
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
