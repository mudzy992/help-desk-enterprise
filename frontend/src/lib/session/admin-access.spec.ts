import { describe, expect, it } from "vitest";
import { adminOpsVisibility, canWriteSettings } from "@/lib/session/admin-access";
import { permissionKeys, roleKeys } from "@/lib/session/permission-keys";
import type { SessionCapabilities } from "@/lib/session/use-session-capabilities";

function capabilities(input: {
  readonly superAdmin?: boolean;
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
  /**
   * W2.54 (`BA-authorization-05`): `permissions` are unscoped unless listed in
   * `scopedPermissions`, which models a grant limited to one organizational unit
   * or service.
   */
  readonly scopedPermissions?: readonly string[];
}): SessionCapabilities {
  const roles = input.roles ?? [];
  const permissions = input.permissions ?? [];
  const scoped = input.scopedPermissions ?? [];
  const global = permissions.filter((permission) => !scoped.includes(permission));
  return {
    session: {
      isSuperAdmin: input.superAdmin ?? false,
      roleKeys: roles,
      permissionKeys: permissions,
      globalPermissionKeys: global,
      organizationalUnitId: null,
      organizationalUnitName: null,
      principal: {
        subjectId: "admin-1",
        displayName: "Admin",
        email: "admin@example.com",
        isLocalOnly: false,
      },
    },
    isLoading: false,
    retry: () => undefined,
    hasRole: (role) => roles.includes(role),
    hasPermission: (permission) => permissions.includes(permission),
    hasGlobalPermission: (permission) => global.includes(permission),
  };
}

describe("admin access predicates", () => {
  it("uses one settings-write predicate", () => {
    expect(canWriteSettings(capabilities({ roles: [roleKeys.admin] }))).toBe(false);
    expect(canWriteSettings(capabilities({ permissions: [permissionKeys.settingsWrite] }))).toBe(
      true,
    );
    expect(canWriteSettings(capabilities({ superAdmin: true }))).toBe(true);
  });

  /*
    W2.54 (`BA-authorization-05`): the finding. A `settings.write` grant limited
    to one organizational unit counts as a permission but not as a global
    capability; every `/settings` route requires the permission without a scope,
    so offering the write button would produce nothing but a 403.
  */
  it("does not treat a unit-scoped settings grant as a global capability", () => {
    expect(
      canWriteSettings(
        capabilities({
          permissions: [permissionKeys.settingsWrite],
          scopedPermissions: [permissionKeys.settingsWrite],
        }),
      ),
    ).toBe(false);
  });

  it("keeps ops cards behind their specific permissions", () => {
    const visibility = adminOpsVisibility(
      capabilities({
        roles: [roleKeys.admin],
        permissions: [permissionKeys.opsHealthView, permissionKeys.auditExport],
      }),
    );
    expect(visibility).toEqual({
      health: true,
      manageAlerts: false,
      auditExport: true,
      supportBundle: false,
      securityMetrics: false,
      integrationQueue: false,
      teams: false,
    });
  });

  it("keeps ops cards hidden for a unit-scoped grant", () => {
    const visibility = adminOpsVisibility(
      capabilities({
        roles: [roleKeys.admin],
        permissions: [
          permissionKeys.opsHealthView,
          permissionKeys.opsAlertsManage,
          permissionKeys.auditExport,
          permissionKeys.integrationsQueueManage,
          permissionKeys.integrationsTeamsManage,
        ],
        scopedPermissions: [
          permissionKeys.opsHealthView,
          permissionKeys.opsAlertsManage,
          permissionKeys.auditExport,
          permissionKeys.integrationsQueueManage,
          permissionKeys.integrationsTeamsManage,
        ],
      }),
    );
    // Only the two role-based flags follow the role boundary, not the grant.
    expect(visibility).toEqual({
      health: false,
      manageAlerts: false,
      auditExport: false,
      supportBundle: false,
      securityMetrics: false,
      integrationQueue: false,
      teams: false,
    });
  });

  it("shows every ops surface to a super admin", () => {
    expect(Object.values(adminOpsVisibility(capabilities({ superAdmin: true })))).not.toContain(
      false,
    );
  });
});
