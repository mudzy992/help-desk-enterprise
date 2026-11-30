import { allPermissionKeys, permissionKeys } from './authorization.constants';
import type { AuthorizationPrincipal } from '../authentication/authentication.types';
import type { AuthorizationContext } from './authorization.types';
import { toCurrentSessionResponse } from './to-current-session-response';

const principal: AuthorizationPrincipal = {
  subjectId: 'user-1',
  email: 'admin@example.com',
  displayName: 'Super Admin',
  isLocalOnly: true,
};

describe('toCurrentSessionResponse', () => {
  it('reports the full permission set for a local SuperAdmin, all of it global', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: true,
      isSuperAdmin: true,
      assignments: [
        {
          roleKey: 'SUPER_ADMIN',
          permissionKeys: [],
          organizationalUnitId: null,
          organizationalUnitPath: null,
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    expect(response.isSuperAdmin).toBe(true);
    expect(response.roleKeys).toEqual(['SUPER_ADMIN']);
    expect(response.permissionKeys).toHaveLength(allPermissionKeys.length);
    expect(response.permissionKeys).toContain(permissionKeys.serviceFormsWrite);
    // Every SuperAdmin capability is installation-wide, and every grant says so.
    expect(response.globalPermissionKeys).toEqual(response.permissionKeys);
    expect(response.grants).toHaveLength(allPermissionKeys.length);
    expect(
      response.grants.every(
        (grant) =>
          grant.organizationalUnitId === null &&
          grant.organizationalUnitPath === null &&
          grant.serviceId === null,
      ),
    ).toBe(true);
  });

  it('deduplicates permissions granted through several scoped assignments', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: false,
      isSuperAdmin: false,
      assignments: [
        {
          roleKey: 'AGENT',
          permissionKeys: [permissionKeys.ticketAttachmentsUpload],
          organizationalUnitId: 'ou-1',
          organizationalUnitPath: '/IT',
          serviceId: null,
        },
        {
          roleKey: 'AGENT',
          permissionKeys: [permissionKeys.ticketAttachmentsUpload],
          organizationalUnitId: 'ou-2',
          organizationalUnitPath: '/HR',
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    expect(response.roleKeys).toEqual(['AGENT']);
    expect(response.permissionKeys).toEqual([permissionKeys.ticketAttachmentsUpload]);
  });

  /*
    W2.54 (`BA-authorization-05`): the union of permissions is not a capability.
    A permission held only inside an organizational unit must not appear as a
    global one — that is the false capability the finding describes (the client
    renders the action, the backend answers 403).
  */
  it('keeps an organizational-unit-scoped permission out of the global set', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: true,
      isSuperAdmin: false,
      assignments: [
        {
          roleKey: 'ADMIN',
          permissionKeys: [permissionKeys.settingsWrite, permissionKeys.ticketAttachmentsDownload],
          organizationalUnitId: 'ou-1',
          organizationalUnitPath: '/IT',
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    expect(response.permissionKeys).toEqual(
      [permissionKeys.settingsWrite, permissionKeys.ticketAttachmentsDownload].sort(),
    );
    expect(response.globalPermissionKeys).toEqual([]);
    expect(response.grants).toEqual([
      {
        permissionKey: permissionKeys.settingsWrite,
        organizationalUnitId: 'ou-1',
        organizationalUnitPath: '/IT',
        serviceId: null,
      },
      {
        permissionKey: permissionKeys.ticketAttachmentsDownload,
        organizationalUnitId: 'ou-1',
        organizationalUnitPath: '/IT',
        serviceId: null,
      },
    ]);
  });

  it('treats only the unscoped assignment as global when both kinds exist', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: true,
      isSuperAdmin: false,
      assignments: [
        {
          roleKey: 'ADMIN',
          permissionKeys: [permissionKeys.settingsWrite],
          organizationalUnitId: 'ou-1',
          organizationalUnitPath: '/IT',
          serviceId: null,
        },
        {
          roleKey: 'ADMIN',
          permissionKeys: [permissionKeys.settingsWrite],
          organizationalUnitId: null,
          organizationalUnitPath: null,
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    // One permission, two scopes, one global capability.
    expect(response.permissionKeys).toEqual([permissionKeys.settingsWrite]);
    expect(response.globalPermissionKeys).toEqual([permissionKeys.settingsWrite]);
    expect(response.grants.map((grant) => grant.organizationalUnitId)).toEqual([null, 'ou-1']);
  });

  it('keeps a service-scoped permission out of the global set', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: true,
      isSuperAdmin: false,
      assignments: [
        {
          roleKey: 'AGENT',
          permissionKeys: [permissionKeys.ticketAttachmentsDownload],
          organizationalUnitId: null,
          organizationalUnitPath: null,
          serviceId: 'service-1',
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    expect(response.permissionKeys).toEqual([permissionKeys.ticketAttachmentsDownload]);
    expect(response.globalPermissionKeys).toEqual([]);
  });

  /*
    The evaluator allows the SuperAdmin bypass only for a local account
    (`superAdminNotLocalOnly`). Reporting the bypass for a directory SuperAdmin
    was the same class of false capability.
  */
  it('does not report the SuperAdmin bypass for a non-local account', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: false,
      isSuperAdmin: true,
      assignments: [
        {
          roleKey: 'SUPER_ADMIN',
          permissionKeys: [permissionKeys.userManage],
          organizationalUnitId: 'ou-1',
          organizationalUnitPath: '/IT',
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    expect(response.isSuperAdmin).toBe(true);
    expect(response.permissionKeys).toEqual([permissionKeys.userManage]);
    expect(response.globalPermissionKeys).toEqual([]);
  });

  it('reports a scope-agnostic permission as global even when it is scoped', () => {
    const context: AuthorizationContext = {
      subjectId: 'user-1',
      isLocalOnly: true,
      isSuperAdmin: false,
      assignments: [
        {
          roleKey: 'AGENT',
          permissionKeys: [permissionKeys.onCallRead],
          organizationalUnitId: 'ou-1',
          organizationalUnitPath: '/IT',
          serviceId: null,
        },
      ],
    };
    const response = toCurrentSessionResponse(principal, context);
    // `scopeAgnosticPermissionKeys`: the evaluator accepts these on a route
    // without a scope requirement, so the client may render them globally.
    expect(response.globalPermissionKeys).toEqual([permissionKeys.onCallRead]);
  });

  it('returns an empty capability set when no authorization context exists', () => {
    const response = toCurrentSessionResponse(principal, null);
    expect(response.isSuperAdmin).toBe(false);
    expect(response.roleKeys).toEqual([]);
    expect(response.permissionKeys).toEqual([]);
    expect(response.globalPermissionKeys).toEqual([]);
    expect(response.grants).toEqual([]);
    expect(response.principal.subjectId).toBe('user-1');
    expect(response.organizationalUnitId).toBeNull();
    expect(response.organizationalUnitName).toBeNull();
  });

  it('exposes the user home organizational unit name for ticket create auto-fill', () => {
    const response = toCurrentSessionResponse(principal, null, {
      id: 'ou-it',
      name: 'IT Breza',
    });
    expect(response.organizationalUnitId).toBe('ou-it');
    expect(response.organizationalUnitName).toBe('IT Breza');
  });
});
