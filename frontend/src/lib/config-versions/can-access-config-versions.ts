import { permissionKeys, roleKeys } from "@/lib/session/permission-keys";

export function canOpenConfigVersions(input: {
  readonly isSuperAdmin: boolean;
  readonly roleKeys: readonly string[];
}): boolean {
  return (
    input.isSuperAdmin ||
    input.roleKeys.includes(roleKeys.admin) ||
    input.roleKeys.includes(roleKeys.superAdmin)
  );
}

/**
 * `globalPermissionKeys`, not `permissionKeys`: every config-version route
 * requires `settings.write` without an organizational-unit scope, so a
 * unit-scoped grant is answered with 403 (W2.54, `BA-authorization-05`).
 */
export function canWriteConfigVersions(input: {
  readonly isSuperAdmin: boolean;
  readonly globalPermissionKeys: readonly string[];
}): boolean {
  return input.isSuperAdmin || input.globalPermissionKeys.includes(permissionKeys.settingsWrite);
}

/**
 * Importing a config package (SUPER_ADMIN by default) is installation-wide;
 * same scope rule as the write above.
 */
export function canImportConfigPackage(input: {
  readonly isSuperAdmin: boolean;
  readonly globalPermissionKeys: readonly string[];
}): boolean {
  return (
    input.isSuperAdmin || input.globalPermissionKeys.includes(permissionKeys.configVersionImport)
  );
}
