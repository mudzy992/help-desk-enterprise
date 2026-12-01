import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { controlCompactClassName, errorTextClassName } from "@/components/ui/control";
import {
  organizationalUnitTypes,
  type OrganizationalUnitType,
} from "@/lib/directory/organizational-unit-types";
import {
  collectSubtreeUnitIds,
  collectTreePaths,
  flattenTreeUnitOptions,
  resolveTreeNamespaceSuffix,
} from "@/lib/directory/tree-unit-options";
import {
  previewDistinguishedName,
  validateOrganizationalUnitName,
  type OrganizationalUnitNameProblem,
} from "@/lib/directory/validate-organizational-unit-name";
import { ApiError } from "@/services/api";
import {
  updateOrganizationalUnit,
  type OrganizationalUnitTreeNode,
  type OrganizationalUnitUpdateResponse,
} from "@/services/organizational-units-api";

interface OrganizationalUnitTreeEditFormProperties {
  readonly tree: readonly OrganizationalUnitTreeNode[];
  readonly unit: OrganizationalUnitTreeNode;
  readonly onCancel: () => void;
  readonly onUpdated: (updated: OrganizationalUnitUpdateResponse) => Promise<void>;
}

const problemMessageKeys = {
  empty: "directory.ouNameProblem.empty",
  too_long: "directory.ouNameProblem.too_long",
  forbidden_character: "directory.ouNameProblem.forbidden_character",
  duplicate_path: "directory.ouNameProblem.duplicate_path",
} as const satisfies Record<OrganizationalUnitNameProblem, string>;

const organizationalUnitTypeValues = new Set<string>(organizationalUnitTypes);

function asOrganizationalUnitType(value: string | undefined): OrganizationalUnitType {
  return value !== undefined && organizationalUnitTypeValues.has(value)
    ? (value as OrganizationalUnitType)
    : "SERVICE";
}

/**
 * W2.37c — editing an organizational unit on the tree.
 *
 * Same rules as the create dialog, because it is the same authority: name, parent
 * and type go to `PATCH /organizational-units/:id`; the server derives the
 * distinguished name and realigns the catalogue mirror in the same transaction.
 *
 * The previous editor posted to the **manual-only catalogue** route, so a unit the
 * tree owned (or one whose mirror row had drifted) answered "Ova OU nije u
 * manual-only katalogu" — while the unit was right there in the tree.
 *
 * Two deliberate omissions:
 *
 * - no DN field — a typed DN that disagrees with the parent is the drift this
 *   package removes at the source;
 * - no self/descendant in the parent list — a unit cannot be moved under itself,
 *   and the server would answer `CIRCULAR_HIERARCHY` after a pointless round-trip.
 */
export function OrganizationalUnitTreeEditForm({
  tree,
  unit,
  onCancel,
  onUpdated,
}: OrganizationalUnitTreeEditFormProperties) {
  const { t } = useTranslation();
  const subtreeIds = useMemo(() => collectSubtreeUnitIds(tree, unit.id), [tree, unit.id]);
  const parents = useMemo(
    () => flattenTreeUnitOptions(tree).filter((option) => !subtreeIds.includes(option.id)),
    [tree, subtreeIds],
  );
  const existingPaths = useMemo(() => {
    const ownPath = unit.ouPath;
    return collectTreePaths(tree).filter(
      (path) => ownPath === undefined || !(path === ownPath || path.startsWith(`${ownPath}/`)),
    );
  }, [tree, unit.ouPath]);
  const namespaceSuffix = useMemo(() => resolveTreeNamespaceSuffix(tree), [tree]);

  const [displayName, setDisplayName] = useState(unit.name);
  const [parentId, setParentId] = useState(unit.parentId ?? "");
  const [unitType, setUnitType] = useState<OrganizationalUnitType>(
    asOrganizationalUnitType(unit.type),
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const parent = parents.find((option) => option.id === parentId) ?? null;
  const nameProblem = validateOrganizationalUnitName({
    value: displayName,
    parentOuPath: parent?.ouPath ?? null,
    existingPaths,
  });
  const distinguishedName = previewDistinguishedName({
    value: displayName,
    parentDistinguishedName: parent?.distinguishedName ?? null,
    namespaceSuffix,
  });

  const handleSubmit = async () => {
    if (nameProblem !== null) {
      return;
    }
    setIsSaving(true);
    setErrorMessage(null);
    try {
      const updated = await updateOrganizationalUnit(unit.id, {
        name: displayName.trim(),
        parentId: parentId.length > 0 ? parentId : null,
        type: unitType,
      });
      await onUpdated(updated);
    } catch (error) {
      const described = describeUpdateError(error);
      setErrorMessage(
        described.kind === "duplicate"
          ? t("directory.ouUpdateDuplicate", { path: described.path })
          : described.kind === "invalid_name"
            ? t(problemMessageKeys[described.problem])
            : t(described.key),
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-3 px-5 py-4">
        <label className="block space-y-1">
          <span className="text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            {t("directory.ouParentTreePlaceholder")}
          </span>
          <select
            className={`${controlCompactClassName} w-full`}
            value={parentId}
            aria-label={t("directory.ouParentTreePlaceholder")}
            onChange={(event) => setParentId(event.target.value)}
          >
            <option value="">{t("directory.ouParentRootOption")}</option>
            {parents.map((option) => (
              <option key={option.id} value={option.id}>
                {`${"· ".repeat(option.depth)}${option.label}`}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            {t("directory.ouNamePlaceholder")}
          </span>
          <input
            className={`${controlCompactClassName} w-full`}
            value={displayName}
            aria-label={t("directory.ouNamePlaceholder")}
            aria-invalid={nameProblem !== null}
            onChange={(event) => setDisplayName(event.target.value)}
          />
          {nameProblem !== null && displayName.length > 0 ? (
            <span className={errorTextClassName} role="alert">
              {t(problemMessageKeys[nameProblem])}
            </span>
          ) : null}
        </label>
        <label className="block space-y-1">
          <span className="text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            {t("directory.ouTypePlaceholder")}
          </span>
          <select
            className={`${controlCompactClassName} w-full`}
            value={unitType}
            aria-label={t("directory.ouTypePlaceholder")}
            onChange={(event) => setUnitType(event.target.value as OrganizationalUnitType)}
          >
            {organizationalUnitTypes.map((type) => (
              <option key={type} value={type}>
                {t(`directory.ouType.${type}`)}
              </option>
            ))}
          </select>
        </label>
        <div className="block space-y-1">
          <span className="text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            {t("directory.ouDnPlaceholder")}
          </span>
          <div
            className="block min-h-6 break-all rounded-md border border-border/70 bg-surface px-2 py-1 font-mono text-[11px] text-foreground"
            data-testid="ou-dn-preview"
          >
            {distinguishedName ?? unit.distinguishedName ?? t("directory.ouDnDerivedHint")}
          </div>
          <span className="block text-[11px] text-muted-foreground">
            {t("directory.ouDnDerivedExplain")}
          </span>
        </div>
        {errorMessage !== null ? (
          <p role="alert" className={errorTextClassName}>
            {errorMessage}
          </p>
        ) : null}
      </div>
      <div className="mt-auto flex gap-2 border-t border-border/70 px-5 py-4">
        <Button
          size="sm"
          variant="primary"
          disabled={isSaving || nameProblem !== null || displayName.trim().length === 0}
          onClick={() => void handleSubmit()}
        >
          {t("directory.ouSave")}
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel}>
          {t("settings.drawer.cancel")}
        </Button>
      </div>
    </div>
  );
}

type UpdateErrorMessage =
  | { readonly kind: "duplicate"; readonly path: string }
  | { readonly kind: "invalid_name"; readonly problem: OrganizationalUnitNameProblem }
  | {
      readonly kind: "message";
      readonly key:
        | "directory.ouUpdateFailed"
        | "directory.ouUpdateParentMissing"
        | "directory.ouUpdateCycle"
        | "directory.ouUpdateNamespaceUnknown"
        | "directory.ouUpdateForbidden"
        | "directory.ouUpdateStale";
    };

/**
 * Pure mapping on purpose: passing the overloaded `t` into a helper makes
 * TypeScript 5.x crash ("No error for last overload signature"), and the code
 * would be less testable for no gain. Every branch names the reason and the next
 * action; the backend sentence never reaches the screen.
 */
function describeUpdateError(error: unknown): UpdateErrorMessage {
  if (!(error instanceof ApiError)) {
    return { kind: "message", key: "directory.ouUpdateFailed" };
  }
  const details = (error.details ?? {}) as Record<string, unknown>;
  if (error.code === "INVALID_NAME") {
    const reason = typeof details.reason === "string" ? details.reason : "forbidden_character";
    const problem: OrganizationalUnitNameProblem =
      reason === "empty" || reason === "too_long" || reason === "duplicate_path"
        ? reason
        : "forbidden_character";
    return { kind: "invalid_name", problem };
  }
  if (error.code === "DUPLICATE_OU_PATH" || error.code === "DUPLICATE_DISTINGUISHED_NAME") {
    const path =
      typeof details.organizationalUnitPath === "string"
        ? details.organizationalUnitPath
        : typeof details.distinguishedName === "string"
          ? details.distinguishedName
          : "";
    return { kind: "duplicate", path };
  }
  if (error.code === "INVALID_PARENT" || error.code === "NOT_FOUND") {
    return { kind: "message", key: "directory.ouUpdateParentMissing" };
  }
  if (error.code === "CIRCULAR_HIERARCHY" || error.code === "SELF_PARENT") {
    return { kind: "message", key: "directory.ouUpdateCycle" };
  }
  if (error.code === "DIRECTORY_NAMESPACE_UNKNOWN") {
    return { kind: "message", key: "directory.ouUpdateNamespaceUnknown" };
  }
  if (error.code === "STALE_HIERARCHY_SNAPSHOT") {
    // W2.59: another writer changed this branch (or its parent, or a child) while
    // this dialog was saving. The write was refused instead of applied on top of
    // a stale view of the tree, so the answer is "reload", not "failed".
    return { kind: "message", key: "directory.ouUpdateStale" };
  }
  if (error.code === "FORBIDDEN") {
    return { kind: "message", key: "directory.ouUpdateForbidden" };
  }
  return { kind: "message", key: "directory.ouUpdateFailed" };
}
