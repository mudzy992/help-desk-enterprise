import { useTranslation } from "react-i18next";
import { RelativeTime } from "@/components/ui/relative-time";
import { EmptyState } from "@/components/ui/empty-state";
import { tableHeadClassName, tableRowClassName, tableWrapClassName } from "@/components/ui/control";
import {
  changeLogDiffPath,
  changeLogDiffSides,
  type ChangeLogDiffChange,
} from "@/lib/change-log/change-log-diff-view";
import {
  changeLogActorLabel,
  type ChangeLogActorLabelKeys,
} from "@/lib/change-log/change-log-actor-label";
import type { SlaChangeLogEntry } from "@/services/sla-api";
import { ScrollRegion } from "@/components/ui/scroll-region";

/** W3.82 (`BA-clog-18`): one key per actor kind, so none of them borrows another's name. */
const actorLabelKeys: ChangeLogActorLabelKeys = {
  system: "sla.changeSystemActor",
  deleted: "sla.changeDeletedActor",
  deletedWithName: "sla.changeDeletedActorWithName",
  erased: "sla.changeErasedActor",
  unknown: "sla.changeUnknownActor",
  unknownWithName: "sla.changeUnknownActorWithName",
  nameless: "sla.changeNamelessActor",
};

interface SlaChangeLogPanelProperties {
  readonly entries: readonly SlaChangeLogEntry[];
}

export function SlaChangeLogPanel({ entries }: SlaChangeLogPanelProperties) {
  const { t, i18n } = useTranslation();
  const formatChange = (change: ChangeLogDiffChange): string => {
    const sides = changeLogDiffSides(change);
    const before = sides.before.present
      ? stringifyChange(sides.before.value)
      : t("ui.changeLog.notSet");
    const after = sides.after.present
      ? stringifyChange(sides.after.value)
      : t("ui.changeLog.removed");
    return `${changeLogDiffPath(change)}: ${before} → ${after}`;
  };
  if (entries.length === 0) {
    return <EmptyState title={t("sla.changeLogEmptyTitle")} body={t("sla.changeLogEmptyBody")} />;
  }
  return (
    <ScrollRegion className={tableWrapClassName}>
      <table className="w-full min-w-[640px] text-left">
        <thead>
          <tr className="border-b border-border/70">
            <th className={`${tableHeadClassName} px-4 py-2.5`}>{t("sla.changeWhen")}</th>
            <th className={`${tableHeadClassName} px-4 py-2.5`}>{t("sla.changeWho")}</th>
            <th className={`${tableHeadClassName} px-4 py-2.5`}>{t("sla.changeReason")}</th>
            <th className={`${tableHeadClassName} px-4 py-2.5`}>{t("sla.changeDiff")}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id} className={tableRowClassName}>
              <td className="px-4 text-[12.5px]">
                <RelativeTime value={entry.createdAt} locale={i18n.language} />
              </td>
              <td className="px-4 text-[12.5px]">
                {changeLogActorLabel(entry, actorLabelKeys, t)}
              </td>
              <td className="px-4 text-[12.5px]">{entry.reason}</td>
              <td className="px-4 text-[12px] text-muted-foreground">
                {/* W3.75 (`BA-clog-11`): `null` is "cannot read", not "no changes". */}
                {entry.diff === null
                  ? t(
                      entry.diffStatus === "sealed"
                        ? entry.diffSealedReason === "erasure"
                          ? "ui.changeLog.sealedErasure"
                          : "ui.changeLog.sealedRetention"
                        : entry.diffStatus === "unsupported"
                          ? "ui.changeLog.newerVersion"
                          : "ui.changeLog.unreadable",
                    )
                  : entry.diff.changes.length === 0
                    ? entry.diff.action
                    : entry.diff.changes.map((change) => formatChange(change)).join("; ")}
                {entry.diffDroppedEntries > 0
                  ? ` · ${t("ui.changeLog.droppedEntries", { count: entry.diffDroppedEntries })}`
                  : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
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
