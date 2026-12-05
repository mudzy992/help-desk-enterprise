import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { RelativeTime } from "@/components/ui/relative-time";
import {
  tableHeadClassName,
  tableRowClassName,
  tableWrapClassName,
  rowActionButtonClassName,
} from "@/components/ui/control";
import { cn } from "@/lib/utils";
import {
  configVersionBadgeTone,
  configVersionStatusLabelKey,
} from "@/lib/config-versions/config-version-display";
import type { ConfigVersion } from "@/services/config-versions-types";
import { ScrollRegion } from "@/components/ui/scroll-region";

interface ConfigVersionListProperties {
  readonly versions: readonly ConfigVersion[];
  readonly selectedId: string | null;
  readonly onSelect: (versionId: string) => void;
  /** W3.67 (`BA-config-versioning-15`): the list is one page; this loads the next. */
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  readonly onLoadMore?: () => void;
}

export function ConfigVersionList({
  versions,
  selectedId,
  onSelect,
  hasMore = false,
  isLoadingMore = false,
  onLoadMore,
}: ConfigVersionListProperties) {
  const { t, i18n } = useTranslation();

  return (
    <div>
      <ScrollRegion className={tableWrapClassName}>
        <table className="w-full min-w-[720px] text-left text-[13px]">
          <thead className={`border-b border-border/70 ${tableHeadClassName}`}>
            <tr>
              <th className="px-3 py-2">{t("configVersions.columnVersion")}</th>
              <th className="px-3 py-2">{t("configVersions.columnStatus")}</th>
              <th className="px-3 py-2">{t("configVersions.columnNotes")}</th>
              <th className="px-3 py-2">{t("configVersions.columnCreated")}</th>
              <th className="px-3 py-2">{t("configVersions.columnActivated")}</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((version) => (
              <tr
                key={version.id}
                className={cn(
                  tableRowClassName,
                  "cursor-pointer",
                  selectedId === version.id ? "bg-primary/10 hover:bg-primary/10" : "",
                )}
                /* a11y-row-link: the button in the first cell is the keyboard entry. */
                onClick={() => onSelect(version.id)}
              >
                <td className="tnum px-3">
                  <button
                    type="button"
                    className={rowActionButtonClassName}
                    aria-current={selectedId === version.id ? "true" : undefined}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(version.id);
                    }}
                  >
                    v{version.version}
                  </button>
                </td>
                <td className="px-3">
                  <Badge tone={configVersionBadgeTone(version.status)}>
                    {t(configVersionStatusLabelKey(version.status))}
                  </Badge>
                  {version.snapshotIntegrity === "corrupt" ? (
                    <Badge tone="danger" dot={false} className="ml-1.5">
                      {t("configVersions.snapshotIntegrity.corrupt")}
                    </Badge>
                  ) : null}
                  {/*
                    W3.68 (`BA-config-versioning-16`): the retention policy emptied this
                    snapshot. The row is still the audit trail of the change, so it stays
                    in the list - with a label that keeps an operator from reading the
                    (now empty) configuration as the one that was applied.
                  */}
                  {version.snapshotRedactedAt ? (
                    <Badge tone="warning" dot={false} className="ml-1.5">
                      {t("configVersions.snapshotRedacted")}
                    </Badge>
                  ) : null}
                </td>
                <td className="max-w-[280px] truncate px-3 text-[12px] text-muted-foreground">
                  {version.releaseNotes ?? t("configVersions.noNotes")}
                </td>
                <td className="px-3">
                  <RelativeTime value={version.createdAt} locale={i18n.language} />
                </td>
                <td className="px-3">
                  {version.activatedAt ? (
                    <RelativeTime value={version.activatedAt} locale={i18n.language} />
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
      {hasMore && onLoadMore ? (
        <div className="mt-2 flex justify-center">
          <button
            type="button"
            className={rowActionButtonClassName}
            disabled={isLoadingMore}
            onClick={onLoadMore}
          >
            {isLoadingMore ? t("configVersions.loadingMore") : t("configVersions.loadMore")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
