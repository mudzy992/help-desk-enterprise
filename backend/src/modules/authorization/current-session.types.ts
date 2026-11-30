/**
 * W2.54 (`BA-authorization-05`): one effective grant, with the scope it was
 * issued for.
 *
 * `permissionKeys` alone said *that* the subject holds a permission, not
 * *where*. A client cannot tell an installation-wide capability from one that
 * is limited to a single organizational unit or service, so it renders a global
 * action, the operator clicks it and the backend — which always checked scope —
 * answers 403. The grant list is the missing half of the same fact; the backend
 * stays the only enforcement point.
 */
export type CurrentSessionGrant = {
  readonly permissionKey: string;
  /** `null` = installation-wide. */
  readonly organizationalUnitId: string | null;
  readonly organizationalUnitPath: string | null;
  /** `null` = every service. */
  readonly serviceId: string | null;
};

export type CurrentSessionResponse = {
  readonly principal: {
    readonly subjectId: string;
    readonly email: string;
    readonly displayName: string;
    readonly isLocalOnly: boolean;
  };
  readonly isSuperAdmin: boolean;
  readonly roleKeys: readonly string[];
  /**
   * Every permission the subject holds in **at least one** scope: the union of
   * `grants`. For "may I act everywhere?" use `globalPermissionKeys`.
   */
  readonly permissionKeys: readonly string[];
  /**
   * Permissions this session can exercise **without** an organizational-unit or
   * service scope — the only capabilities a client may render as global
   * (installation settings, imports, exports of the whole installation).
   * Computed with the same rules `evaluateAuthorizationAccess` applies to a
   * route that requires no scope.
   */
  readonly globalPermissionKeys: readonly string[];
  /** One entry per (permission, scope); deduplicated and deterministically ordered. */
  readonly grants: readonly CurrentSessionGrant[];
  readonly organizationalUnitId: string | null;
  readonly organizationalUnitName: string | null;
  /** Optional modules that are switched on (menus follow them; APIs still check). */
  readonly modules: {
    readonly cmdb: boolean;
    readonly problems: boolean;
    readonly changes: boolean;
  };
};
