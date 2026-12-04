import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PanelSkeleton } from "@/components/ui/skeleton";
import { canRunConfigVersionShadow } from "@/lib/config-versions/config-version-actions";
import type {
  ConfigShadowDiff,
  ConfigShadowEvidence,
  ConfigVersion,
} from "@/services/config-versions-types";

interface ConfigVersionShadowPanelProperties {
  readonly version: ConfigVersion;
  readonly canWrite: boolean;
  readonly isBusy: boolean;
  readonly isLoading: boolean;
  readonly result: ConfigShadowDiff | null;
  readonly onShadow: () => void;
}

/**
 * W3.64 (`BA-config-versioning-12`): the panel used to render only the run this tab
 * performed. A reload erased it, and after activation the whole panel disappeared -
 * exactly when an auditor wants to know what the run said. The recorded evidence now
 * comes from the server (`version.shadow`), so it survives both.
 */
export function ConfigVersionShadowPanel({
  version,
  canWrite,
  isBusy,
  isLoading,
  result,
  onShadow,
}: ConfigVersionShadowPanelProperties) {
  const { t } = useTranslation();
  const recorded = version.shadow ?? null;
  const canRun = canWrite && canRunConfigVersionShadow(version.status);

  if (!canRun && recorded === null) {
    return (
      <p className="text-[12.5px] text-muted-foreground">{t("configVersions.shadowUnavailable")}</p>
    );
  }

  return (
    <div className="grid gap-3">
      {canRun ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isBusy || isLoading}
          onClick={onShadow}
        >
          {t("configVersions.shadowRun")}
        </Button>
      ) : null}
      {isLoading ? (
        <PanelSkeleton className="mt-0" label={t("configVersions.shadowLoading")} />
      ) : null}
      {!isLoading && result !== null ? (
        <ul className="fade-in grid gap-1.5 text-[12.5px] leading-5 text-muted-foreground">
          <li>
            {t("configVersions.shadowRoutingResult", {
              count: result.routingGroupMismatches,
              sampleSize: result.sampleSize,
            })}
          </li>
          <li>
            {t("configVersions.shadowSlaResult", {
              count: result.slaRuleMismatches,
              sampleSize: result.sampleSize,
            })}
          </li>
        </ul>
      ) : null}
      {!isLoading && result === null && recorded !== null ? (
        <RecordedRun evidence={recorded} />
      ) : null}
    </div>
  );
}

function RecordedRun({ evidence }: { readonly evidence: ConfigShadowEvidence }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-[12.5px] leading-5">
      <p className="font-medium">
        {t(
          evidence.accepted ? "configVersions.shadowAccepted" : "configVersions.shadowNotAccepted",
        )}
      </p>
      <ul className="grid gap-1.5 text-muted-foreground">
        <li>
          {t("configVersions.shadowRoutingResult", {
            count: evidence.routingGroupMismatches,
            sampleSize: evidence.sampleSize,
          })}
        </li>
        <li>
          {t("configVersions.shadowSlaResult", {
            count: evidence.slaRuleMismatches,
            sampleSize: evidence.sampleSize,
          })}
        </li>
        <li>
          {t("configVersions.shadowThresholdResult", {
            mismatchRatio: formatRatio(evidence.mismatchRatio),
            maxMismatchRatio: formatRatio(evidence.maxMismatchRatio),
          })}
        </li>
        <li>{t("configVersions.shadowRecordedAt", { runAt: evidence.runAt })}</li>
      </ul>
    </div>
  );
}

function formatRatio(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}
