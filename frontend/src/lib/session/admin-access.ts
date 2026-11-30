import { permissionKeys, roleKeys } from "@/lib/session/permission-keys";
import type { SessionCapabilities } from "@/lib/session/use-session-capabilities";

/**
 * Settings are an installation-wide surface: every `/settings` route requires
 * `settings.write` and no organizational-unit scope, so a grant limited to one
 * unit is answered with 403. The capability must therefore be the *global* one
 * (W2.54, `BA-authorization-05`), otherwise the screen offers an action the
 * backend refuses.
 */
export function canWriteSettings(capabilities: SessionCapabilities): boolean {
  return (
    capabilities.session?.isSuperAdmin === true ||
    capabilities.hasGlobalPermission(permissionKeys.settingsWrite)
  );
}

export type AdminOpsVisibility = {
  readonly health: boolean;
  readonly manageAlerts: boolean;
  readonly auditExport: boolean;
  readonly supportBundle: boolean;
  readonly securityMetrics: boolean;
  readonly integrationQueue: boolean;
  readonly teams: boolean;
};

export function adminOpsVisibility(capabilities: SessionCapabilities): AdminOpsVisibility {
  const superAdmin = capabilities.session?.isSuperAdmin === true;
  return {
    // Every flag below is installation-wide data and every backing route
    // (`/ops/health`, alerts, `/audit-log/export`, `/integration-queue`,
    // `/integrations/teams`) requires the permission without an OU scope, so a
    // unit-scoped grant is answered with 403 — use the global capability.
    health: superAdmin || capabilities.hasGlobalPermission(permissionKeys.opsHealthView),
    manageAlerts: superAdmin || capabilities.hasGlobalPermission(permissionKeys.opsAlertsManage),
    auditExport: superAdmin || capabilities.hasGlobalPermission(permissionKeys.auditExport),
    supportBundle: superAdmin || capabilities.hasRole(roleKeys.superAdmin),
    // Security metrics intentionally follow the support-bundle boundary: both
    // expose installation-wide security information rather than OU-scoped data.
    securityMetrics: superAdmin || capabilities.hasRole(roleKeys.superAdmin),
    integrationQueue:
      superAdmin || capabilities.hasGlobalPermission(permissionKeys.integrationsQueueManage),
    teams: superAdmin || capabilities.hasGlobalPermission(permissionKeys.integrationsTeamsManage),
  };
}
