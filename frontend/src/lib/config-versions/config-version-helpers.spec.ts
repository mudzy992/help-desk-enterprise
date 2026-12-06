import { describe, expect, it } from "vitest";
import {
  canImportConfigPackage,
  canOpenConfigVersions,
  canWriteConfigVersions,
} from "@/lib/config-versions/can-access-config-versions";
import {
  canActivateConfigVersion,
  canRollbackConfigVersion,
  canRunConfigVersionShadow,
  canValidateConfigVersion,
} from "@/lib/config-versions/config-version-actions";
import {
  filterConfigVersions,
  formatConfigDiffChange,
} from "@/lib/config-versions/config-version-display";
import { mapConfigVersionError } from "@/lib/config-versions/map-config-version-error";
import { requireConfigChangeReason } from "@/lib/config-versions/require-config-change-reason";
import { permissionKeys } from "@/lib/session/permission-keys";
import { ApiError } from "@/services/api";
import type { ConfigVersion } from "@/services/config-versions-types";

const version = (status: ConfigVersion["status"], id = status): ConfigVersion => ({
  id,
  version: 1,
  status,
  releaseNotes: null,
  createdByUserId: null,
  activatedAt: null,
  createdAt: "2026-09-14T10:00:00.000Z",
  updatedAt: "2026-09-14T10:00:00.000Z",
  rollbackOfVersion: null,
});

describe("config version helpers", () => {
  it("gates open/write access", () => {
    expect(canOpenConfigVersions({ isSuperAdmin: true, roleKeys: [] })).toBe(true);
    expect(canOpenConfigVersions({ isSuperAdmin: false, roleKeys: ["ADMIN"] })).toBe(true);
    expect(canOpenConfigVersions({ isSuperAdmin: false, roleKeys: ["AGENT"] })).toBe(false);
    expect(
      canWriteConfigVersions({
        isSuperAdmin: false,
        globalPermissionKeys: [permissionKeys.settingsWrite],
      }),
    ).toBe(true);
    expect(canWriteConfigVersions({ isSuperAdmin: false, globalPermissionKeys: [] })).toBe(false);
    // W2.54: a unit-scoped `settings.write` is not a global capability, so it
    // never reaches this input at all — the empty list is what the page passes
    // when the backend reports no global grant.
    expect(
      canImportConfigPackage({
        isSuperAdmin: false,
        globalPermissionKeys: [permissionKeys.settingsWrite],
      }),
    ).toBe(false);
  });

  it("enables validate/activate/rollback by status", () => {
    expect(canValidateConfigVersion("DRAFT")).toBe(true);
    expect(canRunConfigVersionShadow("DRAFT")).toBe(true);
    expect(canRunConfigVersionShadow("VALIDATED")).toBe(true);
    expect(canRunConfigVersionShadow("SHADOW")).toBe(true);
    expect(canRunConfigVersionShadow("ACTIVE")).toBe(false);
    expect(canRunConfigVersionShadow("ROLLED_BACK")).toBe(false);
    expect(canActivateConfigVersion("DRAFT")).toBe(false);
    expect(canActivateConfigVersion("VALIDATED")).toBe(true);
    expect(canActivateConfigVersion("ACTIVE")).toBe(false);
    expect(canRollbackConfigVersion("ACTIVE")).toBe(true);
    expect(canRollbackConfigVersion("DRAFT")).toBe(false);
  });

  it("requires a non-empty reason under 512 characters", () => {
    expect(requireConfigChangeReason("  ")).toBeNull();
    expect(requireConfigChangeReason("rollback after failed SLA")).toBe(
      "rollback after failed SLA",
    );
    expect(requireConfigChangeReason("x".repeat(513))).toBeNull();
  });

  it("filters by status and formats diff rows", () => {
    const items = [version("DRAFT", "d"), version("ACTIVE", "a")];
    expect(filterConfigVersions(items, "ALL")).toHaveLength(2);
    expect(filterConfigVersions(items, "ACTIVE").map((item) => item.id)).toEqual(["a"]);
    const absent = { before: "(not set)", after: "(removed)" };
    expect(
      formatConfigDiffChange({ op: "replace", path: "sla.rules", before: 1, after: 2 }, absent),
    ).toBe("sla.rules: 1 → 2");
    expect(formatConfigDiffChange({ op: "add", path: "sla.rules", after: null }, absent)).toBe(
      "sla.rules: (not set) → —",
    );
    expect(formatConfigDiffChange({ op: "remove", path: "sla.rules", before: null }, absent)).toBe(
      "sla.rules: — → (removed)",
    );
    expect(formatConfigDiffChange({ op: "replace", path: "", before: {}, after: [] }, absent)).toBe(
      "$: {} → []",
    );
    // W3.70 (`BA-clog-06`): the backend stores JSON Pointers now, and the panel
    // must read them as the same location the dot-era rows named.
    expect(
      formatConfigDiffChange({ op: "replace", path: "/sla/rules", before: 1, after: 2 }, absent),
    ).toBe("sla.rules: 1 → 2");
  });

  it("maps backend error codes", () => {
    expect(mapConfigVersionError(new ApiError(503, "CONFIG_VERSIONING_DISABLED", "x"))).toBe(
      "configVersions.errorDisabled",
    );
    expect(mapConfigVersionError(new ApiError(400, "SHADOW_MODE_DISABLED", "x"))).toBe(
      "configVersions.errorShadowDisabled",
    );
    expect(mapConfigVersionError(new ApiError(400, "REASON_REQUIRED", "x"))).toBe(
      "configVersions.errorReason",
    );
    expect(mapConfigVersionError(new ApiError(400, "CONFIG_VALIDATION_FAILED", "x"))).toBe(
      "configVersions.errorValidation",
    );
    expect(mapConfigVersionError(new ApiError(409, "CONFIG_CATALOG_STATE_CONFLICT", "x"))).toBe(
      "configVersions.errorValidation",
    );
    expect(
      mapConfigVersionError(new ApiError(400, "CONFIG_CATALOG_INVARIANT_VIOLATION", "x")),
    ).toBe("configVersions.errorValidation");
    // W3.27: a lost activation race says "reload", not "check the input".
    expect(mapConfigVersionError(new ApiError(409, "CONFIG_STALE", "x"))).toBe(
      "configVersions.errorStale",
    );
    // W3.28: parity refusal means "nothing was activated", a different instruction.
    expect(mapConfigVersionError(new ApiError(409, "CONFIG_APPLY_PARITY_MISMATCH", "x"))).toBe(
      "configVersions.errorParity",
    );
    // W3.33: an apply that wrote less than the snapshot carried is the same
    // instruction — nothing was activated.
    expect(mapConfigVersionError(new ApiError(409, "CONFIG_APPLY_INCOMPLETE", "x"))).toBe(
      "configVersions.errorParity",
    );
    // W3.68: the retention policy emptied the snapshot — a different instruction from
    // "corrupted" (nothing to repair) and from "stale" (nothing to reload).
    expect(mapConfigVersionError(new ApiError(409, "CONFIG_SNAPSHOT_REDACTED", "x"))).toBe(
      "configVersions.errorSnapshotRedacted",
    );
  });
});
