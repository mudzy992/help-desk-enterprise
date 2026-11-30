import { permissionKeys } from './authorization.constants';
import type { AuthorizationContext } from './authorization.types';
import { evaluateAuthorizationAccess } from './evaluate-authorization-access';
import { toCurrentSessionResponse } from './to-current-session-response';

/**
 * W2.54 (`BA-authorization-05`) — the contract between the session response and
 * the guard.
 *
 * The finding was a capability the client believed in and the backend refused:
 * `permissionKeys` said yes, the route answered 403. The fix is only correct if
 * the two answers **cannot** diverge, so this suite asks both sides the same
 * question for a matrix of grants:
 *
 *   `globalPermissionKeys` contains the key  ⇔  a route that requires only that
 *   key and has no organizational-unit/service scope is allowed.
 *
 * The right-hand side is the real `evaluateAuthorizationAccess`, i.e. the call
 * the guard makes; nothing here re-implements the scope rules.
 */
const principal = {
  subjectId: 'user-1',
  email: 'user@example.test',
  displayName: 'User',
  isLocalOnly: true,
};

function context(input: {
  readonly isSuperAdmin?: boolean;
  readonly isLocalOnly?: boolean;
  readonly assignments: AuthorizationContext['assignments'];
}): AuthorizationContext {
  return {
    subjectId: principal.subjectId,
    isLocalOnly: input.isLocalOnly ?? true,
    isSuperAdmin: input.isSuperAdmin ?? false,
    assignments: input.assignments,
  };
}

function guardAllows(unscopedContext: AuthorizationContext, permissionKey: string): boolean {
  return evaluateAuthorizationAccess({
    context: unscopedContext,
    requiredRoles: [],
    requiredPermissions: [permissionKey],
    organizationalUnitId: null,
    organizationalUnitPath: null,
    serviceId: null,
    requireOrganizationalUnitScope: false,
    requireServiceScope: false,
  });
}

const scopes = {
  global: {
    organizationalUnitId: null,
    organizationalUnitPath: null,
    serviceId: null,
  },
  unit: {
    organizationalUnitId: 'ou-1',
    organizationalUnitPath: '/IT',
    serviceId: null,
  },
  service: {
    organizationalUnitId: null,
    organizationalUnitPath: null,
    serviceId: 'service-1',
  },
  unitAndService: {
    organizationalUnitId: 'ou-1',
    organizationalUnitPath: '/IT',
    serviceId: 'service-1',
  },
} as const;

const interestingKeys = [
  permissionKeys.settingsWrite,
  permissionKeys.userManage,
  permissionKeys.organizationalUnitManage,
  permissionKeys.groupManage,
  permissionKeys.onCallRead,
  permissionKeys.ticketAttachmentsDownload,
] as const;

describe('current-session global capabilities match the guard', () => {
  for (const [scopeName, scope] of Object.entries(scopes)) {
    for (const permissionKey of interestingKeys) {
      it(`agrees for a single ${scopeName} grant of ${permissionKey}`, () => {
        const scopedContext = context({
          assignments: [{ roleKey: 'ADMIN', permissionKeys: [permissionKey], ...scope }],
        });
        const response = toCurrentSessionResponse(principal, scopedContext);
        expect(response.globalPermissionKeys.includes(permissionKey)).toBe(
          guardAllows(scopedContext, permissionKey),
        );
      });
    }
  }

  it('agrees when the same permission arrives through two different scopes', () => {
    const mixed = context({
      assignments: [
        {
          roleKey: 'ADMIN',
          permissionKeys: [permissionKeys.settingsWrite],
          ...scopes.unit,
        },
        {
          roleKey: 'ADMIN',
          permissionKeys: [permissionKeys.settingsWrite],
          ...scopes.global,
        },
        {
          roleKey: 'AGENT',
          permissionKeys: [permissionKeys.ticketAttachmentsDownload],
          ...scopes.service,
        },
      ],
    });
    const response = toCurrentSessionResponse(principal, mixed);
    for (const permissionKey of [
      permissionKeys.settingsWrite,
      permissionKeys.ticketAttachmentsDownload,
    ]) {
      expect(response.globalPermissionKeys.includes(permissionKey)).toBe(
        guardAllows(mixed, permissionKey),
      );
    }
    // The concrete expectation behind the equivalence: the unscoped grant is the
    // only reason `settings.write` is global, and the service-scoped ticket
    // permission stays scoped even though the session holds it.
    expect(response.globalPermissionKeys).toEqual([permissionKeys.settingsWrite]);
  });

  it('agrees for a local SuperAdmin — every catalog permission is global', () => {
    const superAdmin = context({
      isSuperAdmin: true,
      isLocalOnly: true,
      assignments: [],
    });
    const response = toCurrentSessionResponse(principal, superAdmin);
    expect(response.globalPermissionKeys.length).toBeGreaterThan(0);
    for (const permissionKey of response.globalPermissionKeys) {
      expect(guardAllows(superAdmin, permissionKey)).toBe(true);
    }
    expect(response.globalPermissionKeys).toContain(permissionKeys.settingsWrite);
  });

  it('agrees for a directory SuperAdmin — the bypass does not fire, nothing is global', () => {
    const directorySuperAdmin = context({
      isSuperAdmin: true,
      isLocalOnly: false,
      assignments: [
        {
          roleKey: 'SUPER_ADMIN',
          permissionKeys: [permissionKeys.userManage],
          ...scopes.global,
        },
      ],
    });
    const response = toCurrentSessionResponse(principal, directorySuperAdmin);
    expect(response.globalPermissionKeys).toEqual([]);
    expect(guardAllows(directorySuperAdmin, permissionKeys.userManage)).toBe(false);
  });

  it('agrees when there is no context at all', () => {
    const response = toCurrentSessionResponse(principal, null);
    expect(response.permissionKeys).toEqual([]);
    expect(response.globalPermissionKeys).toEqual([]);
    expect(response.grants).toEqual([]);
    expect(guardAllows(context({ assignments: [] }), permissionKeys.settingsWrite)).toBe(false);
  });

  it('never reports a global capability the guard would refuse, for every catalog key', () => {
    // One unit-scoped grant carrying the whole catalog: the shape a "domain
    // admin" gets. Nothing may surface as installation-wide.
    const unitAdmin = context({
      assignments: [
        {
          roleKey: 'ADMIN',
          permissionKeys: Object.values(permissionKeys),
          ...scopes.unit,
        },
      ],
    });
    const response = toCurrentSessionResponse(principal, unitAdmin);
    const leaked = response.globalPermissionKeys.filter(
      (permissionKey) => !guardAllows(unitAdmin, permissionKey),
    );
    expect(leaked).toEqual([]);
    // Every catalog key is still reported as *a* permission (scoped screens keep
    // working); the scope-agnostic ones are the only globally usable ones.
    expect(response.permissionKeys).toHaveLength(Object.values(permissionKeys).length);
    expect(response.globalPermissionKeys).toEqual(
      [...response.globalPermissionKeys].sort((left, right) => left.localeCompare(right)),
    );
    expect(new Set(response.globalPermissionKeys).size).toBe(response.globalPermissionKeys.length);
  });
});
