import type { AuthorizationPrincipal } from '../authentication/authentication.types';
import type { AuthorizationContext } from './authorization.types';
import type { CurrentSessionGrant, CurrentSessionResponse } from './current-session.types';
import { allPermissionKeys } from './authorization.constants';
import { evaluateAuthorizationAccess } from './evaluate-authorization-access';

/**
 * W2.54 (`BA-authorization-05`): the response carries the **scope** of every
 * permission, not only the permission.
 *
 * **Zašto.** `permissionKeys` je bio union svih ključeva iz svih assignmenta.
 * Klijent nije mogao razlikovati instalacijsku sposobnost od one koja vrijedi
 * samo u jednoj organizacionoj jedinici ili za jedan servis, pa je prikazivao
 * globalnu akciju; backend je (uvijek) provjeravao scope i odgovarao 403 —
 * pogrešan capability UX, bez bypassa.
 *
 * **Sada.** `grants` nosi (`permissionKey`, `organizationalUnitId`, `serviceId`)
 * po jednom assignmentu, a `globalPermissionKeys` je izveden
 * **istom odlukom** koju izvršava guard: za svaku kandidat-permisiju pita se
 * `evaluateAuthorizationAccess` nad **stvarnim** kontekstom, sa zahtjevom koji
 * traži tu permisiju i **nema** OU/service scope locator. Nema drugog pravila
 * koje bi moglo odlutati od evaluatora — izvedba je poziv, ne kopija.
 *
 * SuperAdmin izuzetak vrijedi samo za **lokalni** račun (`superAdminNotLocalOnly`
 * je deny), pa račun iz imenika ne dobija nijedan globalni capability iako ima
 * ulogu — i to ne zato što je posebno napisano, nego zato što evaluator tako
 * odgovara.
 *
 * Backend ostaje jedini enforcement; ovo je ugovor za klijenta.
 */
export function toCurrentSessionResponse(
  principal: AuthorizationPrincipal,
  context: AuthorizationContext | null,
  homeOrganizationalUnit: {
    readonly id: string;
    readonly name: string;
  } | null = null,
  modules: CurrentSessionResponse['modules'] = { cmdb: false, problems: false, changes: false },
): CurrentSessionResponse {
  const isSuperAdmin = context?.isSuperAdmin ?? false;
  // The evaluator allows the SuperAdmin bypass only for a local account.
  const superAdminBypass = isSuperAdmin && (context?.isLocalOnly ?? false);
  const grants = superAdminBypass
    ? allPermissionKeys.map((permissionKey) => ({
        permissionKey,
        organizationalUnitId: null,
        organizationalUnitPath: null,
        serviceId: null,
      }))
    : deduplicateGrants(
        (context?.assignments ?? []).flatMap((assignment) =>
          assignment.permissionKeys.map((permissionKey) => ({
            permissionKey,
            organizationalUnitId: assignment.organizationalUnitId,
            organizationalUnitPath: assignment.organizationalUnitPath,
            serviceId: assignment.serviceId,
          })),
        ),
      );
  // The effective set is the union of the grants, so a scoped-only permission
  // still appears here — the client must use `globalPermissionKeys` for the
  // "everywhere" question.
  const permissionKeys = sortedUnique(grants.map((grant) => grant.permissionKey));
  // Candidates are exactly the permissions this session could possibly hold: the
  // whole catalog for the bypass, the union of the grants otherwise.
  const candidates = superAdminBypass ? allPermissionKeys : permissionKeys;
  return {
    principal: {
      subjectId: principal.subjectId,
      email: principal.email,
      displayName: principal.displayName,
      isLocalOnly: principal.isLocalOnly,
    },
    isSuperAdmin,
    roleKeys: sortedUnique((context?.assignments ?? []).map((assignment) => assignment.roleKey)),
    permissionKeys,
    globalPermissionKeys: sortedUnique(
      candidates.filter((permissionKey) => isGlobalCapability(context, permissionKey)),
    ),
    grants,
    organizationalUnitId: homeOrganizationalUnit?.id ?? null,
    organizationalUnitName: homeOrganizationalUnit?.name ?? null,
    modules,
  };
}

/**
 * "May this session satisfy a route that requires this permission and has no
 * organizational-unit or service scope?" — the guard's own question, asked of
 * the guard.
 *
 * Deliberately a call and not a re-implementation: the scope rules (both
 * `else if` branches, the `scopeAgnosticPermissionKeys` allow-list and the
 * local-only SuperAdmin bypass) stay in one place, and a change there can no
 * longer leave the session response claiming a capability the backend refuses.
 */
function isGlobalCapability(context: AuthorizationContext | null, permissionKey: string): boolean {
  return evaluateAuthorizationAccess({
    context,
    requiredRoles: [],
    requiredPermissions: [permissionKey],
    permissionMatchMode: 'any',
    organizationalUnitId: null,
    organizationalUnitPath: null,
    serviceId: null,
    requireOrganizationalUnitScope: false,
    requireServiceScope: false,
  });
}

function deduplicateGrants(grants: readonly CurrentSessionGrant[]): readonly CurrentSessionGrant[] {
  const seen = new Map<string, CurrentSessionGrant>();
  for (const grant of grants) {
    const key = [
      grant.permissionKey,
      grant.organizationalUnitId ?? '',
      grant.organizationalUnitPath ?? '',
      grant.serviceId ?? '',
    ].join('\u0000');
    if (!seen.has(key)) seen.set(key, grant);
  }
  return [...seen.values()].sort((left, right) => {
    const byPermission = left.permissionKey.localeCompare(right.permissionKey);
    if (byPermission !== 0) return byPermission;
    const byUnit = (left.organizationalUnitPath ?? '').localeCompare(
      right.organizationalUnitPath ?? '',
    );
    if (byUnit !== 0) return byUnit;
    return (left.serviceId ?? '').localeCompare(right.serviceId ?? '');
  });
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}
