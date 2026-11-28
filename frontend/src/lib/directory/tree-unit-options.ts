import type { OrganizationalUnitTreeNode } from "@/services/organizational-units-api";

/**
 * W2.36c: the create dialog used to offer the **catalogue** as the parent list,
 * which contained rows the tree had never received — the operator could pick a
 * parent that does not exist and then wonder why the child never appeared. The
 * parent list is now the real tree.
 */
export type TreeUnitOption = {
  readonly id: string;
  readonly label: string;
  readonly ouPath: string | null;
  readonly distinguishedName: string | null;
  readonly depth: number;
};

export function flattenTreeUnitOptions(
  nodes: readonly OrganizationalUnitTreeNode[],
  depth = 0,
): readonly TreeUnitOption[] {
  // Written as a loop on purpose: TypeScript crashes ("No error for last overload
  // signature") on `flatMap` whose callback mixes an object with a readonly array.
  const options: TreeUnitOption[] = [];
  for (const node of nodes) {
    options.push({
      id: node.id,
      label: node.ouPath !== undefined && node.ouPath.length > 0 ? node.ouPath : node.name,
      ouPath: node.ouPath ?? null,
      distinguishedName: node.distinguishedName ?? null,
      depth,
    });
    options.push(...flattenTreeUnitOptions(node.children, depth + 1));
  }
  return options;
}

/** Every path already present in the tree, used for the duplicate check. */
export function collectTreePaths(nodes: readonly OrganizationalUnitTreeNode[]): readonly string[] {
  return flattenTreeUnitOptions(nodes)
    .map((option) => option.ouPath)
    .filter((path): path is string => path !== null);
}

/**
 * The `DC=` part new root units are created in. The server is authoritative; this
 * only lets the dialog show the exact DN before the operator saves.
 */
export function resolveTreeNamespaceSuffix(
  nodes: readonly OrganizationalUnitTreeNode[],
): string | null {
  const withName = flattenTreeUnitOptions(nodes).find(
    (option) => typeof option.distinguishedName === "string" && option.distinguishedName.length > 0,
  );
  const distinguishedName = withName?.distinguishedName ?? null;
  if (distinguishedName === null) {
    return null;
  }
  const commaIndex = distinguishedName.indexOf(",");
  return commaIndex === -1 ? null : distinguishedName.slice(commaIndex + 1);
}

/**
 * W2.37c: the edit dialog offers the same tree parents, minus the unit itself and
 * its own subtree — a unit cannot become its own descendant. The server refuses
 * that too (`CIRCULAR_HIERARCHY`); hiding the option is what keeps the mistake
 * out of reach instead of explaining it after a failed save.
 */
export function collectSubtreeUnitIds(
  nodes: readonly OrganizationalUnitTreeNode[],
  unitId: string,
): readonly string[] {
  const root = findTreeNode(nodes, unitId);
  if (root === null) {
    return [unitId];
  }
  const ids: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    ids.push(node.id);
    stack.push(...node.children);
  }
  return ids;
}

function findTreeNode(
  nodes: readonly OrganizationalUnitTreeNode[],
  unitId: string,
): OrganizationalUnitTreeNode | null {
  for (const node of nodes) {
    if (node.id === unitId) {
      return node;
    }
    const nested = findTreeNode(node.children, unitId);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}
