import {
  controlClassName,
  errorTextClassName,
  hintClassName,
  selectClassName,
} from "@/components/ui/control";
import { useTranslation } from "react-i18next";

export interface SupportBundleAuditDateWindow {
  readonly fromDate: string;
  readonly throughDate: string;
}

interface SupportBundleAuditSelectionFieldsProperties {
  readonly dates: SupportBundleAuditDateWindow;
  readonly unitId: string;
  readonly unitOptions: readonly { readonly id: string; readonly label: string }[];
  readonly disabled: boolean;
  readonly isLoadingUnits: boolean;
  readonly unitLoadFailed: boolean;
  readonly isDateWindowValid: boolean;
  readonly onFromDateChange: (fromDate: string) => void;
  readonly onThroughDateChange: (throughDate: string) => void;
  readonly onUnitChange: (unitId: string) => void;
}

export function SupportBundleAuditSelectionFields({
  dates,
  unitId,
  unitOptions,
  disabled,
  isLoadingUnits,
  unitLoadFailed,
  isDateWindowValid,
  onFromDateChange,
  onThroughDateChange,
  onUnitChange,
}: SupportBundleAuditSelectionFieldsProperties) {
  const { t } = useTranslation();
  return (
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
            value={dates.fromDate}
            max={new Date().toISOString().slice(0, 10)}
            disabled={disabled}
            onChange={(event) => onFromDateChange(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
          {t("admin.ops.supportAuditThroughDate")}
          <input
            className={controlClassName}
            type="date"
            value={dates.throughDate}
            max={new Date().toISOString().slice(0, 10)}
            disabled={disabled}
            onChange={(event) => onThroughDateChange(event.target.value)}
          />
        </label>
      </div>
      <label className="grid gap-1.5 text-[12px] font-medium text-foreground">
        {t("admin.ops.supportAuditOrganizationalUnit")}
        <select
          className={selectClassName}
          value={unitId}
          disabled={disabled || isLoadingUnits}
          onChange={(event) => onUnitChange(event.target.value)}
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
      {!isDateWindowValid ? (
        <p className={errorTextClassName}>{t("admin.ops.supportAuditDateRangeInvalid")}</p>
      ) : null}
    </fieldset>
  );
}
