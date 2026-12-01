import {
  bumpOrganizationalUnitCatalogRevision,
  invalidateOrganizationalUnitScopeCache,
} from '../../common/cache/scope-catalog-cache';
import { formatDistinguishedNameAttribute } from '../../common/ldap/rfc4514-distinguished-name';
import type { OrganizationalUnitType } from '../../generated/prisma/enums';
import type { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import type { JsonValue } from '../change-log/change-log.types';
import { assertDistinguishedNameMatchesParent } from './assert-distinguished-name-matches-parent';
import { assertOrganizationalUnitIdentityIsAvailable } from './assert-organizational-unit-identity-is-available';
import { assertOrganizationalUnitHierarchySnapshotIsCurrent, organizationalUnitHierarchySnapshot } from './assert-organizational-unit-hierarchy-snapshot';
import { assertParentChangeIsValid } from './assert-parent-change-is-valid';
import { assertRewrittenDistinguishedNamesAreAvailable } from './assert-rewritten-distinguished-names-are-available';
import { assertRewrittenPathsAreAvailable } from './assert-rewritten-paths-are-available';
import { buildOrganizationalUnitPath } from './build-organizational-unit-path';
import { getOrganizationalUnit } from './get-organizational-unit';
import { loadOrganizationalUnit } from './load-organizational-unit';
import { loadParentOrganizationalUnit } from './load-parent-organizational-unit';
import { normalizeDistinguishedName } from './normalize-distinguished-name';
import { normalizeOptionalOrganizationalUnitAttribute } from './normalize-optional-organizational-unit-attribute';
import { normalizeOrganizationalUnitName } from './normalize-organizational-unit-name';
import { lockOrganizationalUnitHierarchy } from './organizational-unit-hierarchy-lock';
import {
  bumpOrganizationalUnitPrincipalVersions,
  scheduleOrganizationalUnitPrincipalInvalidation,
  type OrganizationalUnitPrincipalCommit,
  type OrganizationalUnitPrincipalPublishHook,
} from './organizational-unit-principal-invalidation';
import type {
  OrganizationalUnitAuditContext,
  OrganizationalUnitDetailResponse,
  UpdateOrganizationalUnitInput,
} from './organizational-unit.types';
import { recordOrganizationalUnitChange } from './record-organizational-unit-change';
import { assertSubtreeRewriteWithinBounds } from './assert-subtree-rewrite-within-bounds';
import { rewriteDescendantDistinguishedName } from './rewrite-descendant-distinguished-name';
import { rewriteOrganizationalUnitPath } from './rewrite-organizational-unit-path';
import { throwIfUniqueConstraintViolated } from './throw-if-unique-constraint-violated';
import { OrganizationalUnitError } from './organizational-unit.error';
import { ensureCatalogEntryForOrganizationalUnitId, ensureCatalogEntryForTreeUnit } from '../directory-sync/ensure-catalog-entry-for-tree-unit';
import { recordManualDirectoryCatalogChange } from '../directory-sync/record-manual-directory-catalog-change';
import { resolveDirectoryNamespaceSuffix } from '../directory-sync/resolve-directory-namespace-suffix';

export async function updateOrganizationalUnit(
  prisma: PrismaService,
  organizationalUnitId: string,
  input: UpdateOrganizationalUnitInput,
  context: OrganizationalUnitAuditContext = { actorUserId: null, requestId: null },
  publishPrincipals: OrganizationalUnitPrincipalPublishHook = async () => undefined,
  /**
   * W2.60 (`BA-organizational-units-05`): when present, the durable invalidation
   * notice for every role holder in the rewritten subtree commits with the write.
   */
  cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>,
): Promise<OrganizationalUnitDetailResponse> {
  const current = await loadOrganizationalUnit(prisma, organizationalUnitId);
  const name = input.name === undefined ? current.name : normalizeOrganizationalUnitName(input.name);
  const nextParentId = input.parentId === undefined ? current.parentId : input.parentId;
  if (nextParentId !== current.parentId) {
    await assertParentChangeIsValid(prisma, { organizationalUnitId, nextParentId });
  }
  const parent = await loadParentOrganizationalUnit(prisma, nextParentId);
  const distinguishedName = await resolveNextDistinguishedName(prisma, {
    currentDistinguishedName: current.distinguishedName,
    identityChanged: name !== current.name || nextParentId !== current.parentId,
    name,
    parent,
    explicitDistinguishedName: input.distinguishedName,
  });
  assertDistinguishedNameMatchesParent({
    distinguishedName,
    parentDistinguishedName: parent?.distinguishedName ?? null,
  });
  const ouPath = buildOrganizationalUnitPath({ name, parentPath: parent?.ouPath ?? null });
  /*
    W2.64 (`BA-organizational-units-09`): the decision whether this request writes
    anything is made here, from the values the request already computed — before
    the identity checks, before the descendant read and before the transaction.
    An identical body used to run the whole path anyway: `updatedAt` moved, a
    `organizationalUnit.updated` audit row with empty `before`/`after` appeared,
    and the catalogue revision was bumped, which told every other instance its
    scope snapshot was stale for a change that never happened.
  */
  const nextUnit = {
    name,
    type: input.type ?? current.type,
    distinguishedName,
    ouPath,
    parentId: parent?.id ?? null,
    company: input.company === undefined
      ? current.company
      : normalizeOptionalOrganizationalUnitAttribute(input.company),
    department: input.department === undefined
      ? current.department
      : normalizeOptionalOrganizationalUnitAttribute(input.department),
  };
  const beforeUnit = {
    name: current.name,
    type: current.type,
    distinguishedName: current.distinguishedName,
    ouPath: current.ouPath,
    parentId: current.parentId,
    company: current.company,
    department: current.department,
  };
  const changedFields = (Object.keys(nextUnit) as (keyof typeof nextUnit)[])
    .filter((field) => nextUnit[field] !== beforeUnit[field]);
  if (changedFields.length === 0) {
    // Nothing to write, so nothing to announce: no audit, no revision bump, no
    // principal fence, no scope-cache reset, no lock. The caller still gets the
    // current detail, exactly as it would after a write.
    return getOrganizationalUnit(prisma, organizationalUnitId);
  }
  await assertOrganizationalUnitIdentityIsAvailable(prisma, {
    distinguishedName,
    ouPath,
    excludeId: organizationalUnitId,
  });
  const descendants = await prisma.organizationalUnit.findMany({
    where: { ouPath: { startsWith: `${current.ouPath}/` } },
    select: { id: true, ouPath: true, distinguishedName: true, updatedAt: true },
  });
  // W2.63 (`BA-organizational-units-08`): the rewrite below is one statement per
  // descendant while the hierarchy lock is held, so an oversized subtree is
  // refused here — before the identity availability reads and the transaction.
  assertSubtreeRewriteWithinBounds(descendants.length);
  const rewrittenDescendantPaths = descendants.map((descendant) =>
    rewriteOrganizationalUnitPath({
      currentPath: descendant.ouPath,
      oldAncestorPath: current.ouPath,
      newAncestorPath: ouPath,
    }),
  );
  const rewrittenDescendantDistinguishedNames = descendants.map((descendant) =>
    rewriteDescendantDistinguishedName({
      currentDistinguishedName: descendant.distinguishedName,
      oldAncestorDistinguishedName: current.distinguishedName,
      newAncestorDistinguishedName: distinguishedName,
    }),
  );
  // W2.59: everything above was read outside the lock. The snapshot names the
  // state those reads described; the transaction refuses the write when the
  // committed tree is no longer that state, so the descendant rewrite below can
  // never run against rows an earlier snapshot only believed it had.
  const hierarchySnapshot = organizationalUnitHierarchySnapshot({
    current,
    parent,
    descendants,
  });
  const excludedIds = [organizationalUnitId, ...descendants.map((descendant) => descendant.id)];
  await assertRewrittenPathsAreAvailable(prisma, { excludedIds, nextPaths: rewrittenDescendantPaths });
  await assertRewrittenDistinguishedNamesAreAvailable(prisma, {
    excludedIds,
    nextDistinguishedNames: rewrittenDescendantDistinguishedNames,
  });

  const before = Object.fromEntries(changedFields.map((field) => [field, beforeUnit[field]])) as JsonValue;
  const after = Object.fromEntries(changedFields.map((field) => [field, nextUnit[field]])) as JsonValue;
  const changedScopeUnitIds = nextUnit.ouPath === current.ouPath
    ? []
    : [organizationalUnitId, ...descendants.map((descendant) => descendant.id)];
  let affectedUserIds: readonly string[] = [];
  let committedPrincipals: readonly OrganizationalUnitPrincipalCommit[] = [];

  try {
    await prisma.$transaction(async (transaction) => {
      // W2.59: one tree-wide, transaction-scoped lock orders every hierarchy
      // writer (create, update, delete, directory-screen create). Released at
      // COMMIT/ROLLBACK, so a crashed writer cannot wedge the tree.
      await lockOrganizationalUnitHierarchy(transaction);
      const lockedClient = transaction as unknown as PrismaService;
      await assertOrganizationalUnitHierarchySnapshotIsCurrent(lockedClient, hierarchySnapshot);
      // The values above are still this request's intent (the snapshot proved the
      // rows did not move), but a *sibling* subtree could have taken the paths we
      // computed while this request waited for the lock. Availability is therefore
      // decided again inside the lock, against committed rows only.
      await assertOrganizationalUnitIdentityIsAvailable(lockedClient, {
        distinguishedName,
        ouPath,
        excludeId: organizationalUnitId,
      });
      await assertRewrittenPathsAreAvailable(lockedClient, {
        excludedIds,
        nextPaths: rewrittenDescendantPaths,
      });
      await assertRewrittenDistinguishedNamesAreAvailable(lockedClient, {
        excludedIds,
        nextDistinguishedNames: rewrittenDescendantDistinguishedNames,
      });
      await transaction.organizationalUnit.update({
        where: { id: organizationalUnitId },
        data: nextUnit,
      });
      for (const [index, descendant] of descendants.entries()) {
        await transaction.organizationalUnit.update({
          where: { id: descendant.id },
          data: {
            ouPath: rewrittenDescendantPaths[index],
            distinguishedName: rewrittenDescendantDistinguishedNames[index],
          },
        });
      }
      // W2.37c: the catalogue row is a mirror of this tree row, and an edit that
      // only touched the tree left the mirror on the old name/path — the next
      // directory read then answered DUPLICATE_PATH or, worse, "OU nije u
      // manual-only katalogu" for the unit the operator had just renamed.
      await syncCatalogMirror(transaction as unknown as Prisma.TransactionClient, {
        previous: {
          name: current.name,
          type: current.type,
          distinguishedName: current.distinguishedName,
          ouPath: current.ouPath,
          parentId: current.parentId,
        },
        next: {
          id: organizationalUnitId,
          name: nextUnit.name,
          type: nextUnit.type,
          distinguishedName: nextUnit.distinguishedName,
          ouPath: nextUnit.ouPath,
          parentId: nextUnit.parentId,
        },
        context,
      });
      await recordOrganizationalUnitChange(
        transaction as unknown as AuditLogWriteClient,
        {
          action: auditLogActions.organizationalUnitUpdated,
          entityId: organizationalUnitId,
          organizationalUnitId,
          actorUserId: context.actorUserId,
          requestId: context.requestId,
          metadata: {
            before,
            after,
            affectedDescendantCount: descendants.length,
          },
        },
      );
      if (changedScopeUnitIds.length > 0) {
        const holders = await transaction.userRole.findMany({
          where: { organizationalUnitId: { in: changedScopeUnitIds } },
          select: { userId: true },
          distinct: ['userId'],
        });
        affectedUserIds = [...new Set(holders.map((holder) => holder.userId))].sort();
      }
      /*
        W2.60: a rename or reparent rewrites the `ouPath` every scoped grant is
        decided on, so the holders' cached principal contexts must be dropped.
        The fence (`authzVersion`) and the durable notice are committed **here**,
        with the write — before this package they were an `@Optional` invalidator
        call after the commit, inside a `try/catch` that swallowed the failure and
        left the old grants effective for the whole TTL.
      */
      committedPrincipals = await bumpOrganizationalUnitPrincipalVersions(
        transaction,
        affectedUserIds,
      );
      await scheduleOrganizationalUnitPrincipalInvalidation(
        cacheInvalidation,
        transaction,
        committedPrincipals,
      );
      // W2.11: a rename or a reparent rewrites `ouPath` for the whole subtree,
      // and `ouPath` is what descendant scope is decided on. Bumped in this
      // transaction: every other instance sees the new revision on its next
      // request instead of after the cache TTL.
      await bumpOrganizationalUnitCatalogRevision(transaction);
    });
  } catch (error) {
    throwIfUniqueConstraintViolated(error);
    throw error;
  }
  if (committedPrincipals.length > 0) {
    try {
      // Only *publishes* the versions the transaction already committed — a
      // failure here delays the tombstone, it cannot resurrect a stale grant.
      await publishPrincipals(committedPrincipals);
    } catch {
      // The OU write is committed; the durable notice owns the retry.
    }
  }
  invalidateOrganizationalUnitScopeCache();
  return getOrganizationalUnit(prisma, organizationalUnitId);
}

/**
 * W2.37c: the tree is the authority for edits, so the UI no longer sends a
 * distinguished name — it only sends the name (and maybe a parent). Derived here
 * and not in the browser: `OU=<name>,<parent DN>` is the one shape the directory
 * reads accept, and a second place computing it is a second way to get it wrong.
 *
 * An explicit DN still wins (API callers and imported trees), and a request that
 * changes neither name nor parent keeps the stored DN untouched — no subtree
 * rewrite for a `type`/`company`-only edit.
 */
async function resolveNextDistinguishedName(
  prisma: PrismaService,
  input: {
    readonly currentDistinguishedName: string;
    readonly identityChanged: boolean;
    readonly name: string;
    readonly parent: { readonly distinguishedName: string } | null;
    readonly explicitDistinguishedName: string | undefined;
  },
): Promise<string> {
  if (input.explicitDistinguishedName !== undefined) {
    return normalizeDistinguishedName(input.explicitDistinguishedName);
  }
  if (!input.identityChanged) {
    return input.currentDistinguishedName;
  }
  // A child hangs directly under its parent's DN; a root unit needs the
  // namespace the tree already uses, because there is no parent to take it from.
  const parentSuffix =
    input.parent === null
      ? await resolveDirectoryNamespaceSuffix(prisma as unknown as Prisma.TransactionClient)
      : input.parent.distinguishedName;
  if (parentSuffix === null) {
    throw new OrganizationalUnitError('DIRECTORY_NAMESPACE_UNKNOWN');
  }
  return normalizeDistinguishedName(
    `${formatDistinguishedNameAttribute('OU', input.name)},${parentSuffix}`,
  );
}

/**
 * W2.37c: keeps `ManualDirectoryOrganizationalUnit` in step with the tree in the
 * same transaction as the OU write. Two cases matter:
 *
 * - the row exists (created by an earlier read or by the install wizard): update
 *   its name/path/DN and its children's, so the catalogue never points at a path
 *   the tree no longer has;
 * - the row does not exist (a unit that only ever lived in the tree): adopt it,
 *   so the directory screen and the OU screen finally talk about the same units.
 */
async function syncCatalogMirror(
  transaction: Prisma.TransactionClient,
  input: {
    readonly previous: {
      readonly name: string;
      readonly type: OrganizationalUnitType;
      readonly distinguishedName: string;
      readonly ouPath: string;
      readonly parentId: string | null;
    };
    readonly next: {
      readonly id: string;
      readonly name: string;
      readonly type: OrganizationalUnitType;
      readonly distinguishedName: string;
      readonly ouPath: string;
      readonly parentId: string | null;
    };
    readonly context: OrganizationalUnitAuditContext;
  },
): Promise<void> {
  const descendants = await transaction.manualDirectoryOrganizationalUnit.findMany({
    where: { organizationalUnitPath: { startsWith: `${input.previous.ouPath}/` } },
    select: { id: true, organizationalUnitPath: true, distinguishedName: true },
  });
  for (const descendant of descendants) {
    await transaction.manualDirectoryOrganizationalUnit.update({
      where: { id: descendant.id },
      data: {
        organizationalUnitPath: rewriteOrganizationalUnitPath({
          currentPath: descendant.organizationalUnitPath,
          oldAncestorPath: input.previous.ouPath,
          newAncestorPath: input.next.ouPath,
        }),
        distinguishedName: rewriteDescendantDistinguishedName({
          currentDistinguishedName: descendant.distinguishedName,
          oldAncestorDistinguishedName: input.previous.distinguishedName,
          newAncestorDistinguishedName: input.next.distinguishedName,
        }),
      },
    });
  }

  const existing = await transaction.manualDirectoryOrganizationalUnit.findFirst({
    where: {
      OR: [
        { organizationalUnitPath: input.previous.ouPath },
        { distinguishedName: input.previous.distinguishedName },
      ],
    },
    select: {
      id: true,
      displayName: true,
      distinguishedName: true,
      organizationalUnitPath: true,
      parentExternalId: true,
      type: true,
    },
  });

  const parentExternalId =
    input.next.parentId === null
      ? null
      : await ensureCatalogEntryForOrganizationalUnitId(transaction, input.next.parentId);

  if (existing === null) {
    await ensureCatalogEntryForTreeUnit(transaction, input.next);
    await recordManualDirectoryCatalogChange(
      transaction as unknown as AuditLogWriteClient,
      {
        action: auditLogActions.directoryCatalogUnitCreated,
        entityId: input.next.id,
        actorUserId: input.context.actorUserId,
        requestId: input.context.requestId,
        metadata: {
          source: 'organizational_units',
          after: {
            name: input.next.name,
            type: input.next.type,
            distinguishedName: input.next.distinguishedName,
            organizationalUnitPath: input.next.ouPath,
            parentExternalId,
          },
        },
      },
    );
    return;
  }

  await transaction.manualDirectoryOrganizationalUnit.update({
    where: { id: existing.id },
    data: {
      displayName: input.next.name,
      distinguishedName: input.next.distinguishedName,
      organizationalUnitPath: input.next.ouPath,
      parentExternalId,
      type: input.next.type,
    },
  });
  await recordManualDirectoryCatalogChange(
    transaction as unknown as AuditLogWriteClient,
    {
      action: auditLogActions.directoryCatalogUnitUpdated,
      entityId: existing.id,
      actorUserId: input.context.actorUserId,
      requestId: input.context.requestId,
      metadata: {
        source: 'organizational_units',
        affectedDescendantCount: descendants.length,
        before: {
          name: existing.displayName,
          type: existing.type,
          distinguishedName: existing.distinguishedName,
          organizationalUnitPath: existing.organizationalUnitPath,
          parentExternalId: existing.parentExternalId,
        },
        after: {
          name: input.next.name,
          type: input.next.type,
          distinguishedName: input.next.distinguishedName,
          organizationalUnitPath: input.next.ouPath,
          parentExternalId,
        },
      },
    },
  );
}
