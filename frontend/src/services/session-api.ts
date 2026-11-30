import { apiRequestValidated } from "@/services/api";
import { parseCurrentSession } from "@/services/critical-api-parsers";
import type { SessionPrincipal } from "@/services/session-store";

/**
 * One effective grant with the scope it was issued for (W2.54,
 * `BA-authorization-05`). `organizationalUnitId`/`serviceId` are `null` when the
 * grant is not limited to a unit or a service.
 */
export type SessionGrant = {
  readonly permissionKey: string;
  readonly organizationalUnitId: string | null;
  readonly organizationalUnitPath: string | null;
  readonly serviceId: string | null;
};

export type CurrentSessionResponse = {
  readonly principal: SessionPrincipal;
  readonly isSuperAdmin: boolean;
  readonly roleKeys: readonly string[];
  /** Everything the user may do in at least one scope (union of `grants`). */
  readonly permissionKeys: readonly string[];
  /**
   * Permissions exercisable without an organizational-unit or service scope —
   * the only ones a screen may render as installation-wide actions. Absent on
   * older backends; absent means "unknown", never "all".
   */
  readonly globalPermissionKeys?: readonly string[];
  readonly grants?: readonly SessionGrant[];
  readonly organizationalUnitId: string | null;
  readonly organizationalUnitName: string | null;
  /** optional modules that are switched on (menus only). */
  readonly modules?: {
    readonly cmdb: boolean;
    readonly problems?: boolean;
    readonly changes?: boolean;
  };
};

export function getCurrentSession(): Promise<CurrentSessionResponse> {
  return apiRequestValidated("/auth/session", parseCurrentSession);
}
