import type { PrismaService } from '../../common/prisma/prisma.service';
import { OrganizationalUnitError } from './organizational-unit.error';

/**
 * W2.59 (`BA-organizational-units-03`) — the version an edit was computed from.
 *
 * `lockOrganizationalUnitHierarchy` orders the writers, but ordering alone would
 * turn two concurrent renames of the same unit into a silent last-write-wins:
 * the second writer would wait, then apply an edit the operator decided on
 * against a name that no longer exists. The snapshot is the optimistic half of
 * the protocol — it names exactly the state the edit was derived from, and the
 * write is refused with `STALE_HIERARCHY_SNAPSHOT` (409) when that state is no
 * longer the committed one.
 *
 * Three things are part of the snapshot, because each of them can invalidate the
 * computed DN/path without touching the unit row itself:
 *
 * - the unit row (`updatedAt`) — a rename or reparent of *any ancestor* rewrites
 *   this row, so a stale `ouPath` is caught here;
 * - the parent row — the new DN is `OU=<name>,<parent DN>`, so a parent moved
 *   between the read and the lock would otherwise be baked into the write;
 * - every descendant (`id` + `updatedAt`) — the rewrite updates rows read from
 *   an earlier snapshot, and a child added or renamed meanwhile would be missed
 *   (or overwritten) by the blind loop.
 *
 * Timestamps, not a stored version column: `updatedAt` already moves on every
 * write, on every code path, with no schema change and no column anyone can
 * forget to bump. Two writes inside the same millisecond are not distinguished —
 * which is exactly why the advisory lock is the authority for ordering and this
 * check only turns a *stale decision* into a visible conflict.
 */
export type OrganizationalUnitHierarchySnapshot = {
  readonly organizationalUnitId: string;
  /** `ouPath` of the unit as it was read; descendant lookup key of the snapshot. */
  readonly ancestorOuPath: string;
  readonly unitUpdatedAtMs: number;
  readonly parentId: string | null;
  readonly parentUpdatedAtMs: number | null;
  /** `${id}@${updatedAtMs}` per descendant, sorted — a set, not an order. */
  readonly descendants: readonly string[];
};

export function organizationalUnitHierarchySnapshot(input: {
  readonly current: {
    readonly id: string;
    readonly ouPath: string;
    readonly updatedAt: Date;
  };
  readonly parent: { readonly id: string; readonly updatedAt: Date } | null;
  readonly descendants: readonly { readonly id: string; readonly updatedAt: Date }[];
}): OrganizationalUnitHierarchySnapshot {
  return {
    organizationalUnitId: input.current.id,
    ancestorOuPath: input.current.ouPath,
    unitUpdatedAtMs: input.current.updatedAt.getTime(),
    parentId: input.parent?.id ?? null,
    parentUpdatedAtMs: input.parent?.updatedAt.getTime() ?? null,
    descendants: versionSet(input.descendants),
  };
}

export async function assertOrganizationalUnitHierarchySnapshotIsCurrent(
  prisma: PrismaService,
  snapshot: OrganizationalUnitHierarchySnapshot,
): Promise<void> {
  const unit = await prisma.organizationalUnit.findUnique({
    where: { id: snapshot.organizationalUnitId },
    select: { id: true, updatedAt: true },
  });
  if (unit === null) {
    throw new OrganizationalUnitError('NOT_FOUND');
  }
  if (unit.updatedAt.getTime() !== snapshot.unitUpdatedAtMs) {
    throw new OrganizationalUnitError('STALE_HIERARCHY_SNAPSHOT');
  }
  if (snapshot.parentId !== null) {
    const parent = await prisma.organizationalUnit.findUnique({
      where: { id: snapshot.parentId },
      select: { id: true, updatedAt: true },
    });
    if (
      parent === null ||
      parent.updatedAt.getTime() !== snapshot.parentUpdatedAtMs
    ) {
      throw new OrganizationalUnitError('STALE_HIERARCHY_SNAPSHOT');
    }
  }
  const descendants = await prisma.organizationalUnit.findMany({
    where: { ouPath: { startsWith: `${snapshot.ancestorOuPath}/` } },
    select: { id: true, updatedAt: true },
  });
  const current = versionSet(descendants);
  if (
    current.length !== snapshot.descendants.length ||
    current.some((version, index) => version !== snapshot.descendants[index])
  ) {
    throw new OrganizationalUnitError('STALE_HIERARCHY_SNAPSHOT');
  }
}

function versionSet(
  rows: readonly { readonly id: string; readonly updatedAt: Date }[],
): readonly string[] {
  return rows.map((row) => `${row.id}@${row.updatedAt.getTime()}`).sort();
}
