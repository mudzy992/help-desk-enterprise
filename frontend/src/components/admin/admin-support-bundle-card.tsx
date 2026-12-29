import { FileCheck, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IdentityConfirmDialog } from "@/components/auth/identity-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  controlClassName,
  errorTextClassName,
  hintClassName,
  selectClassName,
} from "@/components/ui/control";
import { flattenOriginUnitOptions } from "@/lib/tickets/ticket-display";
import { triggerBlobDownload } from "@/lib/download/trigger-blob-download";
import { ApiError } from "@/services/api";
import {
  approveSupportBundleExport,
  downloadApprovedSupportBundleExport,
  listSupportBundleExportRequests,
  requestSupportBundleExport,
  type SupportBundleAuditSelection,
  type SupportBundleExportRequest,
  type SupportBundleExportScope,
} from "@/services/support-bundle-api";
import { listOrganizationalUnitTree } from "@/services/organizational-units-api";
import { identityStepUpPurpose } from "@/services/security-api";

const minimumReasonLength = 10;
const maximumReasonLength = 500;

function defaultAuditDateWindow(): { readonly fromDate: string; readonly throughDate: string } {
  const today = new Date();
  const throughDate = today.toISOString().slice(0, 10);
  const from = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 6),
  );
  return { fromDate: from.toISOString().slice(0, 10), throughDate };
}

function isValidAuditDateWindow(fromDate: string, throughDate: string): boolean {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/u;
  if (!dateOnly.test(fromDate) || !dateOnly.test(throughDate)) return false;
  const from = Date.parse(`${fromDate}T00:00:00.000Z`);
  const through = Date.parse(`${throughDate}T00:00:00.000Z`);
  const today = new Date().toISOString().slice(0, 10);
  return (
    Number.isFinite(from) &&
    Number.isFinite(through) &&
    new Date(from).toISOString().slice(0, 10) === fromDate &&
    new Date(through).toISOString().slice(0, 10) === throughDate &&
    from <= through &&
    throughDate <= today &&
    through - from < 31 * 86_400_000
  );
}

type PendingAction =
  | {
      readonly kind: "request";
      readonly reason: string;
      readonly scope: readonly SupportBundleExportScope[];
      readonly auditSelection: SupportBundleAuditSelection | null;
    }
  | { readonly kind: "approve"; readonly request: SupportBundleExportRequest }
  | { readonly kind: "download"; readonly request: SupportBundleExportRequest };

interface AdminSupportBundleCardProperties {
  readonly canGenerate: boolean;
  readonly isBusy: boolean;
  readonly currentUserId: string | null;
  readonly onError: (error: unknown) => void;
}

export function AdminSupportBundleCard({
  canGenerate,
  isBusy,
  currentUserId,
  onError,
}: AdminSupportBundleCardProperties) {
  const { t } = useTranslation();
  const [reason, setReason] = useState("");
  const [scope, setScope] = useState<readonly SupportBundleExportScope[]>([]);
  const [auditDates, setAuditDates] = useState(defaultAuditDateWindow);
  const [auditUnitId, setAuditUnitId] = useState("");
  const [unitOptions, setUnitOptions] = useState<readonly { id: string; label: string }[]>([]);
  const [unitLoadFailed, setUnitLoadFailed] = useState(false);
  const [isLoadingUnits, setIsLoadingUnits] = useState(false);
  const [requests, setRequests] = useState<readonly SupportBundleExportRequest[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isActing, setIsActing] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const refreshRequests = useCallback(async () => {
    if (!canGenerate) {
      setRequests([]);
      return;
    }
    setIsLoading(true);
    try {
      setRequests(await listSupportBundleExportRequests());
    } catch (error) {
      onError(error);
    } finally {
      setIsLoading(false);
    }
  }, [canGenerate, onError]);

  useEffect(() => {
    void refreshRequests();
  }, [refreshRequests]);

  useEffect(() => {
    let active = true;
    if (!canGenerate) {
      setUnitOptions([]);
      setAuditUnitId("");
      setUnitLoadFailed(false);
      setIsLoadingUnits(false);
      return () => {
        active = false;
      };
    }
    setIsLoadingUnits(true);
    setUnitLoadFailed(false);
    void listOrganizationalUnitTree()
      .then((tree) => {
        if (!active) return;
        const options = flattenOriginUnitOptions(tree);
        setUnitOptions(options);
        setAuditUnitId((current) =>
          options.some((option) => option.id === current) ? current : "",
        );
      })
      .catch(() => {
        if (active) setUnitLoadFailed(true);
      })
      .finally(() => {
        if (active) setIsLoadingUnits(false);
      });
    return () => {
      active = false;
    };
  }, [canGenerate]);

  const toggleScope = (value: SupportBundleExportScope, checked: boolean) => {
    setScope((current) =>
      checked ? [...current, value] : current.filter((entry) => entry !== value),
    );
  };

  const auditSelected = scope.includes("audit");
  const auditDateWindowValid = isValidAuditDateWindow(auditDates.fromDate, auditDates.throughDate);
  const selectedAudit: SupportBundleAuditSelection | null = auditSelected
    ? {
        fromDate: auditDates.fromDate,
        throughDate: auditDates.throughDate,
        organizationalUnitId: auditUnitId.length === 0 ? null : auditUnitId,
      }
    : null;

  const submitRequest = () => {
    const normalizedReason = reason.trim();
    if (
      normalizedReason.length < minimumReasonLength ||
      normalizedReason.length > maximumReasonLength ||
      scope.length === 0 ||
      (auditSelected && !auditDateWindowValid)
    ) {
      return;
    }
    setPendingAction({
      kind: "request",
      reason: normalizedReason,
      scope: [...scope],
      auditSelection: selectedAudit,
    });
  };

  const performPendingAction = async (code?: string): Promise<void> => {
    const action = pendingAction;
    if (action === null) return;
    setIsActing(true);
    try {
      if (action.kind === "request") {
        await requestSupportBundleExport({
          reason: action.reason,
          scope: action.scope,
          auditSelection: action.auditSelection,
          code,
        });
        setReason("");
        setScope([]);
      } else if (action.kind === "approve") {
        await approveSupportBundleExport({
          requestId: action.request.id,
          scope: action.request.scope,
          auditSelection: action.request.auditSelection,
          code,
        });
      } else {
        const file = await downloadApprovedSupportBundleExport({
          requestId: action.request.id,
          code,
        });
        triggerBlobDownload(file.blob, file.fileName ?? "support-bundle.zip");
      }
      setPendingAction(null);
      await refreshRequests();
    } catch (error) {
      // Invalid TOTP/recovery codes belong inside the confirmation dialog. All
      // other failures get the normal admin error surface and close the prompt.
      if (error instanceof ApiError && error.status === 401) throw error;
      setPendingAction(null);
      onError(error);
    } finally {
      setIsActing(false);
    }
  };

  const confirmTitle =
    pendingAction === null
      ? ""
      : pendingAction.kind === "request"
        ? t("admin.ops.supportRequestConfirmTitle")
        : pendingAction.kind === "approve"
          ? t("admin.ops.supportApprovalConfirmTitle")
          : t("admin.ops.supportDownloadConfirmTitle");
  const confirmDescription =
    pendingAction === null
      ? undefined
      : pendingAction.kind === "request"
        ? t("admin.ops.supportRequestConfirmBody")
        : pendingAction.kind === "approve"
          ? t("admin.ops.supportApprovalConfirmBody")
          : t("admin.ops.supportDownloadConfirmBody");
  const confirmPurpose =
    pendingAction === null
      ? identityStepUpPurpose.supportBundleRequest
      : pendingAction.kind === "request"
        ? identityStepUpPurpose.supportBundleRequest
        : pendingAction.kind === "approve"
          ? identityStepUpPurpose.supportBundleApproval
          : identityStepUpPurpose.supportBundleDownload;
  const confirmSubmitLabel =
    pendingAction === null
      ? t("ui.confirm")
      : pendingAction.kind === "request"
        ? t("admin.ops.supportRequestSubmit")
        : pendingAction.kind === "approve"
          ? t("admin.ops.supportApprove")
          : t("admin.ops.supportDownload");

  return (
    <>
      <Card className="fade-in">
        <div className="px-4 py-4">
          <p className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
            <FileCheck size={14} className="text-ok" />
            {t("admin.ops.supportTitle")}
          </p>
          <p className="mt-1.5 text-[11.5px] leading-[15px] text-muted-foreground">
            {t("admin.ops.supportBody")}
          </p>
          <div className="mt-3 grid gap-2">
            <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
              {t("admin.ops.supportReasonLabel")}
              <textarea
                className={`${controlClassName} min-h-20 resize-y`}
                value={reason}
                minLength={minimumReasonLength}
                maxLength={maximumReasonLength}
                onChange={(event) => setReason(event.target.value)}
                aria-label={t("admin.ops.supportReasonLabel")}
              />
            </label>
            <p className={hintClassName}>
              {t("admin.ops.supportReasonHint", {
                min: minimumReasonLength,
                max: maximumReasonLength,
              })}
            </p>
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-[12px] font-medium text-foreground">
                {t("admin.ops.supportScopeLabel")}
              </legend>
              <Checkbox
                checked={scope.includes("configuration")}
                disabled={!canGenerate || isBusy || isActing}
                onChange={(event) => toggleScope("configuration", event.target.checked)}
                label={t("admin.ops.supportScopeConfiguration")}
              />
              <Checkbox
                checked={scope.includes("audit")}
                disabled={!canGenerate || isBusy || isActing}
                onChange={(event) => toggleScope("audit", event.target.checked)}
                label={t("admin.ops.supportScopeAudit")}
              />
              <Checkbox
                checked={scope.includes("recent-logs")}
                disabled={!canGenerate || isBusy || isActing}
                onChange={(event) => toggleScope("recent-logs", event.target.checked)}
                label={t("admin.ops.supportScopeRecentLogs")}
              />
            </fieldset>
            {auditSelected ? (
              <fieldset className="grid gap-2 rounded-md border border-border/70 p-3">
                <legend className="px-1 text-[12px] font-medium text-foreground">
                  {t("admin.ops.supportAuditSelectionLabel")}
                </legend>
                <p className={hintClassName}>{t("admin.ops.supportAuditSelectionHint")}</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
                    {t("admin.ops.supportAuditFromDate")}
                    <input
                      className={controlClassName}
                      type="date"
                      value={auditDates.fromDate}
                      max={new Date().toISOString().slice(0, 10)}
                      disabled={!canGenerate || isBusy || isActing}
                      onChange={(event) =>
                        setAuditDates((current) => ({ ...current, fromDate: event.target.value }))
                      }
                    />
                  </label>
                  <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
                    {t("admin.ops.supportAuditThroughDate")}
                    <input
                      className={controlClassName}
                      type="date"
                      value={auditDates.throughDate}
                      max={new Date().toISOString().slice(0, 10)}
                      disabled={!canGenerate || isBusy || isActing}
                      onChange={(event) =>
                        setAuditDates((current) => ({
                          ...current,
                          throughDate: event.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
                <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
                  {t("admin.ops.supportAuditOrganizationalUnit")}
                  <select
                    className={selectClassName}
                    value={auditUnitId}
                    disabled={!canGenerate || isBusy || isActing || isLoadingUnits}
                    onChange={(event) => setAuditUnitId(event.target.value)}
                  >
                    <option value="">{t("admin.ops.supportAuditAllUnits")}</option>
                    {unitOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {unitLoadFailed ? (
                  <p className={hintClassName}>{t("admin.ops.supportAuditUnitsUnavailable")}</p>
                ) : null}
                {!auditDateWindowValid ? (
                  <p className={errorTextClassName}>
                    {t("admin.ops.supportAuditDateRangeInvalid")}
                  </p>
                ) : null}
              </fieldset>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="justify-self-start"
              disabled={
                !canGenerate ||
                isBusy ||
                isActing ||
                reason.trim().length < minimumReasonLength ||
                reason.trim().length > maximumReasonLength ||
                scope.length === 0 ||
                (auditSelected && !auditDateWindowValid)
              }
              onClick={submitRequest}
            >
              {t("admin.ops.supportRequestSubmit")}
            </Button>
            {!canGenerate ? (
              <p className={errorTextClassName}>{t("admin.ops.supportForbidden")}</p>
            ) : null}
          </div>

          <section className="mt-4 border-t border-border/70 pt-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[12.5px] font-semibold text-foreground">
                {t("admin.ops.supportRequestsTitle")}
              </h3>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={!canGenerate || isLoading || isActing}
                onClick={() => void refreshRequests()}
              >
                <RefreshCw size={12} /> {t("admin.ops.supportRequestsRefresh")}
              </Button>
            </div>
            {isLoading ? (
              <p className="mt-2 text-[11.5px] text-muted-foreground">
                {t("admin.ops.supportRequestsLoading")}
              </p>
            ) : requests.length === 0 ? (
              <p className="mt-2 text-[11.5px] text-muted-foreground">
                {t("admin.ops.supportRequestsEmpty")}
              </p>
            ) : (
              <ul className="mt-2 grid gap-2">
                {requests.map((request) => {
                  const isRequester = request.requestedByUserId === currentUserId;
                  return (
                    <li
                      key={request.id}
                      className="grid gap-2 rounded-md border border-border/70 bg-elevated/30 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <p className="text-[12px] font-medium text-foreground">{request.reason}</p>
                        <span className="text-[10.5px] text-muted-foreground">
                          {request.status === "PENDING_APPROVAL"
                            ? t("admin.ops.supportStatusPending")
                            : t("admin.ops.supportStatusApproved")}
                        </span>
                      </div>
                      <p className="text-[10.5px] leading-4 text-muted-foreground">
                        {t("admin.ops.supportRequestedBy", { userId: request.requestedByUserId })}
                      </p>
                      <p className="text-[10.5px] leading-4 text-muted-foreground">
                        {t("admin.ops.supportScopeSummary", {
                          scope: request.scope
                            .map((entry) => {
                              switch (entry) {
                                case "configuration":
                                  return t("admin.ops.supportScopeConfiguration");
                                case "audit":
                                  return t("admin.ops.supportScopeAudit");
                                case "recent-logs":
                                  return t("admin.ops.supportScopeRecentLogs");
                              }
                            })
                            .join(", "),
                        })}
                      </p>
                      {request.auditSelection !== null ? (
                        <p className="text-[10.5px] leading-4 text-muted-foreground">
                          {t("admin.ops.supportAuditSelectionSummary", {
                            from: request.auditSelection.fromDate,
                            through: request.auditSelection.throughDate,
                            unit:
                              request.auditSelection.organizationalUnitId === null
                                ? t("admin.ops.supportAuditAllUnits")
                                : (unitOptions.find(
                                    (option) =>
                                      option.id === request.auditSelection?.organizationalUnitId,
                                  )?.label ?? request.auditSelection.organizationalUnitId),
                          })}
                        </p>
                      ) : null}
                      <p className="text-[10.5px] leading-4 text-muted-foreground">
                        {t("admin.ops.supportExpiresAt", {
                          at: new Date(
                            request.approvalExpiresAt ?? request.expiresAt,
                          ).toLocaleString(),
                        })}
                      </p>
                      {request.status === "PENDING_APPROVAL" && !isRequester ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="justify-self-start"
                          disabled={isBusy || isActing}
                          onClick={() => setPendingAction({ kind: "approve", request })}
                        >
                          {t("admin.ops.supportApprove")}
                        </Button>
                      ) : request.status === "PENDING_APPROVAL" ? (
                        <p className="text-[10.5px] leading-4 text-muted-foreground">
                          {t("admin.ops.supportWaitingForApproval")}
                        </p>
                      ) : isRequester ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="justify-self-start"
                          disabled={isBusy || isActing}
                          onClick={() => setPendingAction({ kind: "download", request })}
                        >
                          {t("admin.ops.supportDownload")}
                        </Button>
                      ) : (
                        <p className="text-[10.5px] leading-4 text-muted-foreground">
                          {t("admin.ops.supportWaitingForDownload")}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </Card>

      <IdentityConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open) => !open && !isActing && setPendingAction(null)}
        title={confirmTitle}
        description={confirmDescription}
        submitLabel={confirmSubmitLabel}
        passkeyPurpose={confirmPurpose}
        onSubmit={performPendingAction}
      />
    </>
  );
}
