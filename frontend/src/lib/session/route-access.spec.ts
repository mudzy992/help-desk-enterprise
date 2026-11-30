import { describe, expect, it } from "vitest";
import {
  adminNavigationItem,
  configVersionsNavigationItem,
  dashboardNavigationItem,
  navigationSections,
  reportsNavigationItem,
} from "@/lib/navigation";
import { permissionKeys, roleKeys } from "@/lib/session/permission-keys";
import type { SessionCapabilities } from "@/lib/session/use-session-capabilities";
import {
  canOpenAssets,
  canOpenChanges,
  canOpenProblems,
  canOpenTeamsAdminPage,
  canOpenMyAssets,
  canAccessNavigationItem,
  canOpenAdminArea,
  canOpenPrivacy,
  canOpenReports,
  filterNavigationSections,
} from "@/lib/session/route-access";

function buildCapabilities(input: {
  readonly roleKeys?: readonly string[];
  readonly permissionKeys?: readonly string[];
  /**
   * W2.54 (`BA-authorization-05`): permissions are unscoped by default, so the
   * global set mirrors `permissionKeys` unless a test says otherwise. Pass an
   * empty array to model a grant that is limited to one unit or service.
   */
  readonly globalPermissionKeys?: readonly string[];
  readonly isSuperAdmin?: boolean;
  readonly cmdb?: boolean;
  readonly problems?: boolean;
  readonly changes?: boolean;
}): SessionCapabilities {
  return {
    session: {
      isSuperAdmin: input.isSuperAdmin ?? false,
      roleKeys: input.roleKeys ?? [],
      permissionKeys: input.permissionKeys ?? [],
      organizationalUnitId: null,
      organizationalUnitName: null,
      modules: {
        cmdb: input.cmdb ?? false,
        problems: input.problems ?? false,
        changes: input.changes ?? false,
      },
      principal: {
        subjectId: "user-1",
        displayName: "Test User",
        email: "test@example.com",
        isLocalOnly: false,
      },
    },
    isLoading: false,
    hasPermission: (permission) => (input.permissionKeys ?? []).includes(permission),
    hasGlobalPermission: (permission) =>
      (input.globalPermissionKeys ?? input.permissionKeys ?? []).includes(permission),
    hasRole: (role) => (input.roleKeys ?? []).includes(role),
  };
}

describe("route access", () => {
  it("allows agents into dashboard but not admin navigation", () => {
    const capabilities = buildCapabilities({ roleKeys: [roleKeys.agent] });
    expect(canAccessNavigationItem(dashboardNavigationItem, capabilities)).toBe(true);
    expect(canAccessNavigationItem(adminNavigationItem, capabilities)).toBe(false);
    expect(canOpenAdminArea(capabilities)).toBe(false);
  });

  it("allows admins into reports when export permissions exist", () => {
    const capabilities = buildCapabilities({
      roleKeys: [roleKeys.admin],
      permissionKeys: [permissionKeys.reportsExport],
    });
    expect(canOpenReports(capabilities)).toBe(true);
    expect(canAccessNavigationItem(reportsNavigationItem, capabilities)).toBe(true);
  });

  it("hides admin-only sections for agents in sidebar filtering", () => {
    const capabilities = buildCapabilities({ roleKeys: [roleKeys.agent] });
    const visible = filterNavigationSections(navigationSections, capabilities);
    const labels = visible.flatMap((section) => section.items.map((item) => item.path));
    expect(labels).toContain("/");
    expect(labels).not.toContain("/admin");
    expect(labels).not.toContain("/admin/config-versions");
    expect(canAccessNavigationItem(configVersionsNavigationItem, capabilities)).toBe(false);
  });

  it("allows superadmin into all navigation entries", () => {
    const capabilities = buildCapabilities({
      isSuperAdmin: true,
      cmdb: true,
      problems: true,
      changes: true,
    });
    const visible = filterNavigationSections(navigationSections, capabilities);
    expect(visible.flatMap((section) => section.items)).toHaveLength(
      navigationSections.flatMap((section) => section.items).length,
    );
  });
});

describe("canOpenAssets / canOpenMyAssets", () => {
  it("needs the module switched on", () => {
    expect(canOpenAssets(buildCapabilities({ isSuperAdmin: true }))).toBe(false);
    expect(canOpenMyAssets(buildCapabilities({ roleKeys: [roleKeys.user] }))).toBe(false);
  });

  it("opens the register for asset.read and my equipment for everyone", () => {
    expect(
      canOpenAssets(buildCapabilities({ cmdb: true, permissionKeys: [permissionKeys.assetRead] })),
    ).toBe(true);
    expect(canOpenAssets(buildCapabilities({ cmdb: true, roleKeys: [roleKeys.user] }))).toBe(false);
    expect(canOpenMyAssets(buildCapabilities({ cmdb: true, roleKeys: [roleKeys.user] }))).toBe(
      true,
    );
  });
});

describe("canOpenProblems", () => {
  it("needs the module and problem.read", () => {
    expect(canOpenProblems(buildCapabilities({ isSuperAdmin: true }))).toBe(false);
    expect(
      canOpenProblems(
        buildCapabilities({ problems: true, permissionKeys: [permissionKeys.problemRead] }),
      ),
    ).toBe(true);
    expect(canOpenProblems(buildCapabilities({ problems: true, roleKeys: [roleKeys.user] }))).toBe(
      false,
    );
  });
});

describe("canOpenChanges", () => {
  it("needs the module and change.read", () => {
    expect(canOpenChanges(buildCapabilities({ isSuperAdmin: true }))).toBe(false);
    expect(
      canOpenChanges(
        buildCapabilities({ changes: true, permissionKeys: [permissionKeys.changeRead] }),
      ),
    ).toBe(true);
    expect(canOpenChanges(buildCapabilities({ changes: true, roleKeys: [roleKeys.user] }))).toBe(
      false,
    );
  });
});

describe("canOpenTeamsAdminPage", () => {
  it("needs integrations.teams.manage or super admin", () => {
    expect(canOpenTeamsAdminPage(buildCapabilities({ roleKeys: [roleKeys.admin] }))).toBe(false);
    expect(
      canOpenTeamsAdminPage(
        buildCapabilities({ permissionKeys: [permissionKeys.integrationsTeamsManage] }),
      ),
    ).toBe(true);
    expect(canOpenTeamsAdminPage(buildCapabilities({ isSuperAdmin: true }))).toBe(true);
  });

  it("refuses a unit-scoped grant for the installation-wide Teams page", () => {
    // The route has no organizational-unit scope, so this grant is answered
    // with 403 — the menu entry must not appear.
    const capabilities = buildCapabilities({
      permissionKeys: [permissionKeys.integrationsTeamsManage],
      globalPermissionKeys: [],
    });
    expect(canOpenTeamsAdminPage(capabilities)).toBe(false);
  });
});

/*
  W2.54 (`BA-authorization-05`): the two halves of the same fact. A scoped grant
  keeps its module screens (the collection endpoints filter by scope) but no
  longer claims an installation-wide capability.
*/
describe("scoped grants", () => {
  it("keeps a scoped module grant usable", () => {
    const capabilities = buildCapabilities({
      permissionKeys: [permissionKeys.assetRead],
      globalPermissionKeys: [],
      cmdb: true,
    });
    expect(canOpenAssets(capabilities)).toBe(true);
  });

  it("hides the privacy area from a unit-scoped grant", () => {
    const capabilities = buildCapabilities({
      permissionKeys: [permissionKeys.privacyView],
      globalPermissionKeys: [],
    });
    expect(canOpenPrivacy(capabilities)).toBe(false);
  });

  it("opens reports from a scoped reports.export but not from a scoped audit.export", () => {
    expect(
      canOpenReports(
        buildCapabilities({
          roleKeys: [roleKeys.admin],
          permissionKeys: [permissionKeys.reportsExport],
          globalPermissionKeys: [],
        }),
      ),
    ).toBe(true);
    expect(
      canOpenReports(
        buildCapabilities({
          roleKeys: [roleKeys.admin],
          permissionKeys: [permissionKeys.auditExport],
          globalPermissionKeys: [],
        }),
      ),
    ).toBe(false);
  });
});

describe("admin area audience (routing, SLA and email templates)", () => {
  it("allows admins and super admins, not agents", () => {
    expect(canOpenAdminArea(buildCapabilities({ roleKeys: [roleKeys.admin] }))).toBe(true);
    expect(canOpenAdminArea(buildCapabilities({ isSuperAdmin: true }))).toBe(true);
    expect(canOpenAdminArea(buildCapabilities({ roleKeys: [roleKeys.agent] }))).toBe(false);
  });
});
