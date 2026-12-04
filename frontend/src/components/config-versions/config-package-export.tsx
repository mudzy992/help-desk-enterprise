import { Download } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IdentityConfirmDialog } from "@/components/auth/identity-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { hintClassName } from "@/components/ui/control";
import { triggerBlobDownload } from "@/lib/download/trigger-blob-download";
import { ApiError } from "@/services/api";
import { exportConfigPackage } from "@/services/config-versions-api";
import { identityStepUpPurpose } from "@/services/security-api";
import type { ConfigVersion } from "@/services/config-versions-types";

interface ConfigPackageExportProperties {
  readonly version: ConfigVersion;
  readonly isBusy: boolean;
  readonly onError: (error: unknown) => void;
}

/** download an environment-neutral package of this version. */
export function ConfigPackageExport({ version, isBusy, onError }: ConfigPackageExportProperties) {
  const { t } = useTranslation();
  const [includeEnvironmentBound, setIncludeEnvironmentBound] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  /**
   * W3.31 (`BA-config-versioning-07`): a package carries this installation's
   * private settings, so the download asks for a fresh proof of identity first —
   * the same dialog the other privileged actions use, with its own purpose. The
   * environment-bound variant is refused by the server unless the caller is a local
   * SUPER_ADMIN, and the dialog is where they find that out.
   */
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <div className="grid gap-2 border-t border-border/60 pt-3">
      <p className="text-[13px] font-medium">{t("configVersions.package.exportHeading")}</p>
      <p className={hintClassName}>{t("configVersions.package.exportHint")}</p>
      <div className="pt-1">
        <Checkbox
          checked={includeEnvironmentBound}
          disabled={isBusy || isExporting}
          onChange={(event) => setIncludeEnvironmentBound(event.target.checked)}
          label={t("configVersions.package.includeEnvironmentBound")}
        />
      </div>
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isBusy || isExporting}
          onClick={() => setConfirmOpen(true)}
        >
          <Download /> {t("configVersions.package.export")}
        </Button>
      </div>
      <IdentityConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t("configVersions.package.exportConfirmTitle")}
        description={t("configVersions.package.exportConfirmBody")}
        submitLabel={t("configVersions.package.export")}
        passkeyPurpose={identityStepUpPurpose.configExport}
        onSubmit={async (code) => {
          setIsExporting(true);
          try {
            const result = await exportConfigPackage(
              version.id,
              includeEnvironmentBound,
              code,
            );
            triggerBlobDownload(
              result.blob,
              result.fileName ?? `helpdesk-config-v${version.version}.json`,
            );
          } catch (error) {
            // A wrong code stays in the dialog, which renders "invalid code" for a
            // 401; every other refusal (e.g. environment-bound without a local
            // SUPER_ADMIN) is a real answer and belongs on the caller's error surface.
            if (error instanceof ApiError && error.status === 401) {
              throw error;
            }
            setConfirmOpen(false);
            onError(error);
          } finally {
            setIsExporting(false);
          }
        }}
      />
    </div>
  );
}
