import { mapApiError, readApiRequestId, type ApiErrorKey } from "@/lib/map-api-error";
import { flattenOriginUnitOptions } from "@/lib/tickets/ticket-display";
import {
  listOrganizationalUnitTree,
  listOrganizationalUnitUsers,
  type OrganizationalUnitTreeNode,
  type OrganizationalUnitUser,
} from "@/services/organizational-units-api";

export type DirectoryUser = OrganizationalUnitUser & {
  readonly organizationalUnitPath: string;
};

export type DirectoryLoadResult = {
  readonly tree: readonly OrganizationalUnitTreeNode[];
  readonly users: readonly DirectoryUser[];
  readonly errorKey: ApiErrorKey | null;
  readonly requestId: string | null;
  readonly partialFailure: boolean;
};

export async function loadDirectory(): Promise<DirectoryLoadResult> {
  const treeResult = await listOrganizationalUnitTree().then(
    (tree) => ({ ok: true as const, tree, error: null }),
    (error: unknown) => ({
      ok: false as const,
      tree: [] as const,
      error,
    }),
  );
  if (!treeResult.ok) {
    return {
      tree: [],
      users: [],
      errorKey: mapApiError(treeResult.error),
      requestId: readApiRequestId(treeResult.error),
      partialFailure: false,
    };
  }
  const units = flattenOriginUnitOptions(treeResult.tree);
  // W2.63 (`BA-organizational-units-08`): each unit's users are read as pages and
  // walked inside a client budget, so this screen cannot pull an unbounded list
  // for one unit. A walk that ran out of budget before the last page is reported
  // as a partial load instead of being presented as the whole directory.
  const results = await Promise.allSettled(
    units.map(async (unit) => {
      const page = await listOrganizationalUnitUsers(unit.id);
      return {
        truncated: page.truncated,
        users: page.users.map((user) => ({
          ...user,
          organizationalUnitPath: unit.label,
        })),
      };
    }),
  );
  const collected = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value.users : [],
  );
  return {
    tree: treeResult.tree,
    users: dedupeDirectoryUsers(collected),
    errorKey: null,
    requestId: null,
    partialFailure: results.some(
      (result) =>
        result.status === "rejected" || (result.status === "fulfilled" && result.value.truncated),
    ),
  };
}

export function dedupeDirectoryUsers(users: readonly DirectoryUser[]): readonly DirectoryUser[] {
  return [...new Map(users.map((user) => [user.id, user])).values()].sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
}
