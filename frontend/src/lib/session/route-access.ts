import { canOpenConfigVersions } from "@/lib/config-versions/can-access-config-versions";
import type { NavigationItem, NavigationSection } from "@/lib/navigation";
import { permissionKeys, roleKeys } from "@/lib/session/permission-keys";
import type { SessionCapabilities } from "@/lib/session/use-session-capabilities";

export const navigationAccessKinds = {
  authenticated: "authenticated",
  admin: "admin",
  staff: "staff",
  reports: "reports",
  configVersions: "configVersions",
  privacy: "privacy",
  onCall: "onCall",
  assets: "assets",
  myAssets: "myAssets",
  problems: "problems",
  changes: "changes",
  docs: "docs",
} as const;

export type NavigationAccessKind =
  (typeof navigationAccessKinds)[keyof typeof navigationAccessKinds];

export interface NavigationAccessRequirement {
  readonly kind: NavigationAccessKind;
}

export function canOpenAdminArea(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  return (
    session.isSuperAdmin ||
    capabilities.hasRole(roleKeys.admin) ||
    capabilities.hasRole(roleKeys.superAdmin)
  );
}

/**
 * Ticket staff: SuperAdmin, AGENT or ADMIN. Requesters (USER) never work the
 * group inbox, so screens built for handling tickets are hidden from them.
 */
export function isTicketStaff(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  return (
    session.isSuperAdmin ||
    capabilities.hasRole(roleKeys.agent) ||
    capabilities.hasRole(roleKeys.admin) ||
    capabilities.hasRole(roleKeys.superAdmin)
  );
}

export function canOpenReports(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  if (session.isSuperAdmin) {
    return true;
  }
  if (!canOpenAdminArea(capabilities)) {
    return false;
  }
  // `/reports` accepts an organizational-unit scope, so a unit-scoped
  // `reports.export` is usable and stays a union check. The audit export has no
  // scope at all, so it must be the global capability (W2.54).
  return (
    capabilities.hasPermission(permissionKeys.reportsExport) ||
    capabilities.hasGlobalPermission(permissionKeys.auditExport)
  );
}

/**
 * The privacy area needs `privacy.view` (ADMIN, SUPER_ADMIN
 * and a DPO role that holds it); the tabs inside follow manage/anonymize.
 */
export function canOpenPrivacy(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  // `/privacy` requires `privacy.view` without an organizational-unit scope.
  return session.isSuperAdmin || capabilities.hasGlobalPermission(permissionKeys.privacyView);
}

/** The on-call calendar needs `oncall.read` (AGENT, ADMIN, SUPER_ADMIN). */
export function canOpenOnCall(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  return session.isSuperAdmin || capabilities.hasPermission(permissionKeys.onCallRead);
}

/** The CMDB module is on and the viewer holds `asset.read`. */
export function canOpenAssets(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null || session.modules?.cmdb !== true) {
    return false;
  }
  return session.isSuperAdmin || capabilities.hasPermission(permissionKeys.assetRead);
}

/** "My equipment" for every signed-in user while the module is on. */
export function canOpenMyAssets(capabilities: SessionCapabilities): boolean {
  return capabilities.session?.modules?.cmdb === true;
}

/** The problem module is on and the viewer holds `problem.read`. */
export function canOpenProblems(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null || session.modules?.problems !== true) {
    return false;
  }
  return session.isSuperAdmin || capabilities.hasPermission(permissionKeys.problemRead);
}

/** The change module is on and the viewer holds `change.read`. */
export function canOpenChanges(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null || session.modules?.changes !== true) {
    return false;
  }
  return session.isSuperAdmin || capabilities.hasPermission(permissionKeys.changeRead);
}

/** Dokumentacija je dostupna svakom prijavljenom korisniku. */
export function canOpenDocs(capabilities: SessionCapabilities): boolean {
  return capabilities.session !== null;
}

export function canOpenConfigVersionsPage(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  return canOpenConfigVersions({
    isSuperAdmin: session.isSuperAdmin,
    roleKeys: session.roleKeys,
  });
}

/** Administration → Microsoft Teams. */
export function canOpenTeamsAdminPage(capabilities: SessionCapabilities): boolean {
  const session = capabilities.session;
  if (session === null) {
    return false;
  }
  // Installation-wide Microsoft Teams configuration, no OU scope on the route.
  return (
    session.isSuperAdmin || capabilities.hasGlobalPermission(permissionKeys.integrationsTeamsManage)
  );
}

/** Any staff member (tabs inside follow the permissions). */
export function canOpenTemplatesPage(capabilities: SessionCapabilities): boolean {
  return isTicketStaff(capabilities);
}

export function canAccessNavigationItem(
  item: NavigationItem,
  capabilities: SessionCapabilities,
): boolean {
  if (capabilities.session === null) {
    return false;
  }
  switch (item.access.kind) {
    case navigationAccessKinds.authenticated:
      return true;
    case navigationAccessKinds.admin:
      return canOpenAdminArea(capabilities);
    case navigationAccessKinds.staff:
      return isTicketStaff(capabilities);
    case navigationAccessKinds.reports:
      return canOpenReports(capabilities);
    case navigationAccessKinds.configVersions:
      return canOpenConfigVersionsPage(capabilities);
    case navigationAccessKinds.privacy:
      return canOpenPrivacy(capabilities);
    case navigationAccessKinds.onCall:
      return canOpenOnCall(capabilities);
    case navigationAccessKinds.assets:
      return canOpenAssets(capabilities);
    case navigationAccessKinds.myAssets:
      return canOpenMyAssets(capabilities);
    case navigationAccessKinds.problems:
      return canOpenProblems(capabilities);
    case navigationAccessKinds.changes:
      return canOpenChanges(capabilities);
    case navigationAccessKinds.docs:
      return canOpenDocs(capabilities);
    default:
      return false;
  }
}

export function filterNavigationSections(
  sections: readonly NavigationSection[],
  capabilities: SessionCapabilities,
): readonly NavigationSection[] {
  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => canAccessNavigationItem(item, capabilities)),
    }))
    .filter((section) => section.items.length > 0);
}
