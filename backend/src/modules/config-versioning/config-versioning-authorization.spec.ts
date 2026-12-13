import { AUTHORIZATION_REQUIRED_PERMISSIONS_KEY } from '../authorization/authorization.constants';
import { permissionKeys, type PermissionKey } from '../authorization/authorization.constants';
import { ConfigVersioningController } from './config-versioning.controller';

/*
  W3.93 (`BA-config-versioning-20`): the module's authorization policy, as a test.

  Audit 30 §11 listed "scoped/global auth" among the things no test covered. The
  controller carries a class-level `@RequirePermissions(config.version.read)` and every
  mutating route overrides it - which means the *absence* of an override is the whole
  policy for reads, and a new read route silently inherits it. That is exactly the kind
  of claim that must be asserted rather than remembered: this spec reads the metadata
  the guard reads, so a route that forgets its permission (or a write that keeps the
  read one) fails here instead of in production.

  Runtime enforcement belongs to `RoleGuard` and its own spec; this file proves the
  policy the route declares.
*/

function requiredPermissions(target: object): readonly PermissionKey[] {
  const metadata = Reflect.getMetadata(
    AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
    target,
  ) as readonly PermissionKey[] | undefined;
  return metadata ?? [];
}

type RouteName = keyof typeof routePolicies;

const reads: readonly string[] = ['list', 'get', 'diff', 'applyPlan', 'applyContract'];
const writes: readonly string[] = [
  'create',
  'validate',
  'activate',
  'rollback',
  'shadow',
  'exportPackage',
];
const imports: readonly string[] = ['previewImport', 'importPackage'];

const routePolicies = {
  previewImport: permissionKeys.configVersionImport,
  importPackage: permissionKeys.configVersionImport,
  exportPackage: permissionKeys.settingsWrite,
  create: permissionKeys.settingsWrite,
  list: permissionKeys.configVersionRead,
  applyContract: permissionKeys.configVersionRead,
  applyPlan: permissionKeys.configVersionRead,
  diff: permissionKeys.configVersionRead,
  get: permissionKeys.configVersionRead,
  validate: permissionKeys.settingsWrite,
  activate: permissionKeys.settingsWrite,
  rollback: permissionKeys.settingsWrite,
  shadow: permissionKeys.settingsWrite,
} as const;

describe('config version controller authorization (W3.93)', () => {
  it('requires the read permission for the whole controller', () => {
    expect(requiredPermissions(ConfigVersioningController)).toEqual([
      permissionKeys.configVersionRead,
    ]);
  });

  it.each(reads)('lets %s inherit the read permission, so a new read route cannot be wider', (name) => {
    const handler = (
      ConfigVersioningController.prototype as unknown as Record<string, object>
    )[name];
    expect(handler).toBeDefined();
    // No override: the class policy applies, which is `config.version.read`.
    expect(requiredPermissions(handler!)).toEqual([]);
  });

  it.each([...writes, ...imports])(
    '%s overrides the read policy with the permission its action needs',
    (name) => {
      const handler = (
        ConfigVersioningController.prototype as unknown as Record<string, object>
      )[name];
      expect(handler).toBeDefined();
      expect(requiredPermissions(handler!)).toEqual([
        routePolicies[name as RouteName],
      ]);
    },
  );

  it('never lets a read permission write, and never lets an import permission read', () => {
    for (const name of writes) {
      expect(requiredPermissions(
        (ConfigVersioningController.prototype as unknown as Record<string, object>)[name]!,
      )).not.toContain(permissionKeys.configVersionRead);
    }
    for (const name of imports) {
      expect(requiredPermissions(
        (ConfigVersioningController.prototype as unknown as Record<string, object>)[name]!,
      )).not.toContain(permissionKeys.configVersionRead);
    }
    for (const name of reads) {
      const handler = (
        ConfigVersioningController.prototype as unknown as Record<string, object>
      )[name]!;
      expect(requiredPermissions(handler)).not.toContain(permissionKeys.settingsWrite);
    }
  });
});
