import type { ChangeLogDiffChange } from "@/lib/change-log/change-log-diff-view";
import { changeLogDiffPath, changeLogDiffSides } from "@/lib/change-log/change-log-diff-view";
import type { BadgeTone } from "@/lib/ui/presentation-types";
import {
  configVersionStatuses,
  type ConfigVersion,
  type ConfigVersionStatus,
} from "@/services/config-versions-types";

const tones: Record<ConfigVersionStatus, BadgeTone> = {
  [configVersionStatuses.draft]: "neutral",
  [configVersionStatuses.validated]: "info",
  [configVersionStatuses.shadow]: "warning",
  [configVersionStatuses.active]: "success",
  [configVersionStatuses.rolledBack]: "neutral",
};

const statusLabelKeys = {
  DRAFT: "configVersions.statuses.DRAFT",
  VALIDATED: "configVersions.statuses.VALIDATED",
  SHADOW: "configVersions.statuses.SHADOW",
  ACTIVE: "configVersions.statuses.ACTIVE",
  ROLLED_BACK: "configVersions.statuses.ROLLED_BACK",
} as const satisfies Record<ConfigVersionStatus, string>;

export function configVersionStatusLabelKey(status: ConfigVersionStatus) {
  return statusLabelKeys[status];
}

export function configVersionBadgeTone(status: ConfigVersionStatus): BadgeTone {
  return tones[status];
}

export function filterConfigVersions(
  versions: readonly ConfigVersion[],
  status: ConfigVersionStatus | "ALL",
): readonly ConfigVersion[] {
  if (status === "ALL") {
    return versions;
  }
  return versions.filter((version) => version.status === status);
}

/**
 * W3.17 (`BA-clog-01`): an `add` has no previous value and a `remove` has no new
 * one, so the caller supplies the wording instead of the row printing a dash
 * that is indistinguishable from an explicit `null`.
 */
export function formatConfigDiffChange(
  input: ChangeLogDiffChange,
  absent: { readonly before: string; readonly after: string },
): string {
  const sides = changeLogDiffSides(input);
  const before = sides.before.present ? stringifyDiffValue(sides.before.value) : absent.before;
  const after = sides.after.present ? stringifyDiffValue(sides.after.value) : absent.after;
  return `${changeLogDiffPath(input)}: ${before} → ${after}`;
}

export function stringifyDiffValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}
