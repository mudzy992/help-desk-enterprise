import { authorizationRoleKeys, permissionKeys } from '../authorization/authorization.constants';
import type { AuthorizationContext } from '../authorization/authorization.types';
import { decideAuthorizationAccess } from '../authorization/evaluate-authorization-access';

/**
 * W2.61 (`BA-groups-09`): which groups a caller may enumerate, expressed as
 * organizational unit ids the **database** can filter on.
 *
 * The audit found the collection read loading every group and filtering in
 * memory afterwards, which materializes rows the caller is not allowed to see.
 *
 * The rule itself is not re-implemented here: every candidate unit is run
 * through `decideAuthorizationAccess` — the same function the per-resource
 * guard and the previous in-memory filter used — so the SQL predicate can only
 * ever be a projection of the real decision, never an approximation of it.
 */
export type GroupListScope = {
  readonly unrestricted: boolean;
  /** `null` means "everything"; an empty array means "nothing". */
  readonly organizationalUnitIds: readonly string[] | null;
};

/**
 * A path no real unit can have, and that no path scope can cover (coverage
 * requires equality or a `…/` prefix). Allowing it therefore means the caller
 * holds an unscoped grant or is a local SuperAdmin — the only two ways the
 * whole table is readable.
 */
const probeOrganizationalUnitId = '__groups-list-scope-probe__';
const probeOrganizationalUnitPath = '/__groups-list-scope-probe__';

const nothingVisible: GroupListScope = {
  unrestricted: false,
  organizationalUnitIds: [],
};

export function decideGroupListAccess(
  context: AuthorizationContext | null | undefined,
  unit: { readonly id: string; readonly ouPath: string },
): boolean {
  return decideAuthorizationAccess({
    context: context ?? null,
    requiredRoles: [authorizationRoleKeys.admin],
    requiredPermissions: [permissionKeys.groupManage],
    organizationalUnitId: unit.id,
    organizationalUnitPath: unit.ouPath,
    serviceId: null,
    requireOrganizationalUnitScope: true,
    requireServiceScope: false,
  }).allowed;
}

export async function resolveGroupListScope(
  prisma: {
    organizationalUnit: {
      findMany: (input: {
        select: { id: true; ouPath: true };
      }) => Promise<readonly { id: string; ouPath: string }[]>;
    };
  },
  context: AuthorizationContext | null | undefined,
): Promise<GroupListScope> {
  if (context === null || context === undefined || context.subjectId.trim().length === 0) {
    return nothingVisible;
  }
  const probeAllowed = decideGroupListAccess(context, {
    id: probeOrganizationalUnitId,
    ouPath: probeOrganizationalUnitPath,
  });
  if (probeAllowed) {
    return { unrestricted: true, organizationalUnitIds: null };
  }
  /*
    Only the units matter, and only their id and path are read: no group row is
    touched for a caller whose scope turns out to be empty.
  */
  const units = await prisma.organizationalUnit.findMany({
    select: { id: true, ouPath: true },
  });
  const visible = units
    .filter((unit) => decideGroupListAccess(context, unit))
    .map((unit) => unit.id)
    .sort();
  return { unrestricted: false, organizationalUnitIds: visible };
}
