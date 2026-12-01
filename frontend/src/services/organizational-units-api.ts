import { apiRequest } from "@/services/api";

/**
 * W2.36 (`BA-organizational-units-06`): `GET /organizational-units/tree` answers
 * with two shapes. A caller that may manage units gets the admin projection
 * (path, DN, org metadata); everyone else — USER, AGENT, service accounts — gets
 * only `id`, `name`, `type` and `children`. The privileged fields are therefore
 * optional here, and every consumer has to fall back to the label.
 */
export type OrganizationalUnitTreeNode = {
  readonly id: string;
  readonly name: string;
  readonly ouPath?: string;
  readonly type?: string;
  readonly distinguishedName?: string;
  readonly company?: string | null;
  readonly department?: string | null;
  readonly parentId?: string | null;
  readonly children: readonly OrganizationalUnitTreeNode[];
};

export type OrganizationalUnitUser = {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly organizationalUnitId: string | null;
};

export function listOrganizationalUnitTree(): Promise<readonly OrganizationalUnitTreeNode[]> {
  return apiRequest("/organizational-units/tree");
}

export type OrganizationalUnitDeleteWarning = {
  readonly code: string;
  readonly count: number;
};

export type OrganizationalUnitDeleteResponse = {
  readonly warnings: readonly OrganizationalUnitDeleteWarning[];
};

/**
 * W2.37b: the tree is the authority, so deleting a unit is an organizational-unit
 * request again. The screen used to go through the manual-only catalogue and
 * refused with "not in the catalogue" whenever the mirror row was missing — even
 * for a unit the operator had just created. The server removes the mirrored
 * catalogue row in the same transaction.
 */
export function deleteOrganizationalUnit(
  organizationalUnitId: string,
): Promise<OrganizationalUnitDeleteResponse> {
  return apiRequest(`/organizational-units/${encodeURIComponent(organizationalUnitId)}`, {
    method: "DELETE",
  });
}

export type UpdateOrganizationalUnitInput = {
  readonly name?: string;
  readonly type?: string;
  readonly parentId?: string | null;
};

export type OrganizationalUnitUpdateResponse = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly ouPath: string;
  readonly distinguishedName: string;
  readonly parentId: string | null;
};

/**
 * W2.37c: editing is a tree operation, exactly like deleting. The screen used to
 * PATCH the manual-only catalogue row (`…/manual-catalog/:externalId`) and the
 * server answered "this OU is not in the catalogue" for units the tree owned.
 *
 * Only name, parent and type go over the wire: the distinguished name is derived
 * by the server from the parent, so the browser cannot send a DN that disagrees
 * with the tree.
 */
export function updateOrganizationalUnit(
  organizationalUnitId: string,
  input: UpdateOrganizationalUnitInput,
): Promise<OrganizationalUnitUpdateResponse> {
  return apiRequest(`/organizational-units/${encodeURIComponent(organizationalUnitId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * W2.63 (`BA-organizational-units-08`): `GET /organizational-units/:id/users` is a
 * page, not the unit. The server caps `take` at 100 and answers
 * `{ items, total, hasMore, nextCursor }`.
 *
 * A stack deployed before this change still answers with a bare array, so the
 * reader accepts both shapes — the same transition rule the group collection
 * follows. The array form is treated as a complete, single page.
 */
export type OrganizationalUnitUserPage = {
  readonly items: readonly OrganizationalUnitUser[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
};

export const organizationalUnitUserPageSize = 100;

/**
 * How many pages one screen walks for a single unit before it stops and reports
 * the list as truncated. The server bound is per request; this is the client's
 * own bound, so a damaged cursor chain cannot turn into an endless walk.
 */
export const organizationalUnitUserPageBudget = 20;

export async function listOrganizationalUnitUserPage(
  organizationalUnitId: string,
  input: { readonly take?: number; readonly cursor?: string } = {},
): Promise<OrganizationalUnitUserPage> {
  const params = new URLSearchParams();
  params.set("take", String(input.take ?? organizationalUnitUserPageSize));
  if (input.cursor !== undefined) params.set("cursor", input.cursor);
  const response = await apiRequest<OrganizationalUnitUserPage | readonly OrganizationalUnitUser[]>(
    `/organizational-units/${encodeURIComponent(organizationalUnitId)}/users?${params.toString()}`,
  );
  if (Array.isArray(response)) {
    const items: readonly OrganizationalUnitUser[] = response;
    return { items, total: items.length, hasMore: false, nextCursor: null };
  }
  return response as OrganizationalUnitUserPage;
}

export type OrganizationalUnitUserList = {
  readonly users: readonly OrganizationalUnitUser[];
  readonly total: number;
  /** True when the page budget ran out before `hasMore` went false. */
  readonly truncated: boolean;
};

export async function listOrganizationalUnitUsers(
  organizationalUnitId: string,
): Promise<OrganizationalUnitUserList> {
  const users: OrganizationalUnitUser[] = [];
  let cursor: string | undefined;
  let total = 0;
  for (let page = 0; page < organizationalUnitUserPageBudget; page += 1) {
    const result = await listOrganizationalUnitUserPage(organizationalUnitId, {
      take: organizationalUnitUserPageSize,
      ...(cursor === undefined ? {} : { cursor }),
    });
    users.push(...result.items);
    total = result.total;
    if (!result.hasMore) {
      return { users, total, truncated: false };
    }
    if (result.nextCursor === null) {
      // The server said "more" but named no next page: stop rather than re-read
      // the same page forever.
      return { users, total, truncated: true };
    }
    cursor = result.nextCursor;
  }
  return { users, total, truncated: true };
}
