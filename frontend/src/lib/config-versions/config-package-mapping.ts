import type {
  ConfigPackageImportReport,
  ConfigPackageMappings,
  ConfigPackageReferenceKind,
  ConfigPackageResolutionItem,
} from "@/services/config-versions-types";

/** Items that need the admin's attention, blocking first, then by kind/key. */
export function unresolvedConfigPackageItems(
  report: ConfigPackageImportReport,
): readonly ConfigPackageResolutionItem[] {
  return report.items
    .filter((item) => item.status !== "resolved")
    .slice()
    .sort(
      (left, right) =>
        Number(right.blocking) - Number(left.blocking) ||
        left.kind.localeCompare(right.kind) ||
        left.key.localeCompare(right.key),
    );
}

export function canMapConfigPackageItem(
  report: ConfigPackageImportReport,
  kind: ConfigPackageReferenceKind,
): boolean {
  return report.candidates[kind] !== undefined;
}

/** Immutable update; an empty id removes the mapping. */
export function withConfigPackageMapping(
  mappings: ConfigPackageMappings,
  kind: ConfigPackageReferenceKind,
  key: string,
  localId: string,
): ConfigPackageMappings {
  const current = { ...(mappings[kind] ?? {}) };
  if (localId === "") {
    delete current[key];
  } else {
    current[key] = localId;
  }
  const next: ConfigPackageMappings = { ...mappings, [kind]: current };
  if (Object.keys(current).length === 0) {
    delete next[kind];
  }
  return next;
}

/**
 * W3.65 (`BA-config-versioning-13`): the button is enabled by the same blockers the
 * server refuses on - not by "the checksum is fine and the signature is not `invalid`",
 * which is what it used to check.
 */
export function configPackageImportReady(
  report: ConfigPackageImportReport,
  confirmUnsigned: boolean,
): boolean {
  if (!report.canImport || report.blockers.length > 0) {
    return false;
  }
  return report.signature === "valid" || confirmUnsigned;
}

/**
 * W3.65: the only case where the import asks for a fresh identity proof — a package
 * whose signature this installation cannot verify, on an installation that has no key
 * ring at all. When keys exist, an unverifiable file is refused instead.
 */
export function configPackageImportRequiresStepUp(report: ConfigPackageImportReport): boolean {
  return report.signature !== "valid" && !report.policy.signedPackageRequired;
}
