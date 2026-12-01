import {
  bumpOrganizationalUnitCatalogRevision,
  invalidateOrganizationalUnitScopeCache,
} from '../../common/cache/scope-catalog-cache';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import { assertDistinguishedNameMatchesParent } from './assert-distinguished-name-matches-parent';
import { assertOrganizationalUnitIdentityIsAvailable } from './assert-organizational-unit-identity-is-available';
import { buildOrganizationalUnitPath } from './build-organizational-unit-path';
import { loadParentOrganizationalUnit } from './load-parent-organizational-unit';
import { normalizeDistinguishedName } from './normalize-distinguished-name';
import { normalizeOptionalOrganizationalUnitAttribute } from './normalize-optional-organizational-unit-attribute';
import { normalizeOrganizationalUnitName } from './normalize-organizational-unit-name';
import { lockOrganizationalUnitHierarchy } from './organizational-unit-hierarchy-lock';
import type {
  OrganizationalUnitAuditContext,
  CreateOrganizationalUnitInput,
  OrganizationalUnitDetailResponse,
} from './organizational-unit.types';
import { throwIfUniqueConstraintViolated } from './throw-if-unique-constraint-violated';
import { toOrganizationalUnitResponse } from './to-organizational-unit-response';
import { recordOrganizationalUnitChange } from './record-organizational-unit-change';

export async function createOrganizationalUnit(
  prisma: PrismaService,
  input: CreateOrganizationalUnitInput,
  context: OrganizationalUnitAuditContext = { actorUserId: null, requestId: null },
): Promise<OrganizationalUnitDetailResponse> {
  const name = normalizeOrganizationalUnitName(input.name);
  const distinguishedName = normalizeDistinguishedName(input.distinguishedName);
  const parent = await loadParentOrganizationalUnit(prisma, input.parentId);
  assertDistinguishedNameMatchesParent({
    distinguishedName,
    parentDistinguishedName: parent?.distinguishedName ?? null,
  });
  const ouPath = buildOrganizationalUnitPath({
    name,
    parentPath: parent?.ouPath ?? null,
  });
  await assertOrganizationalUnitIdentityIsAvailable(prisma, { distinguishedName, ouPath });

  try {
    const created = await prisma.$transaction(async (transaction) => {
      // W2.59: `parent` and the free-identity check were read before this
      // transaction. Under the same lock every hierarchy writer takes, the parent
      // is re-read here and the path is rebuilt from its committed `ouPath`, so a
      // concurrent rename/reparent of the parent cannot leave a child on a path
      // its parent no longer has. The DN is still the caller's input and is
      // re-validated against that same committed parent.
      await lockOrganizationalUnitHierarchy(transaction);
      const lockedClient = transaction as unknown as PrismaService;
      const lockedParent = await loadParentOrganizationalUnit(lockedClient, input.parentId);
      assertDistinguishedNameMatchesParent({
        distinguishedName,
        parentDistinguishedName: lockedParent?.distinguishedName ?? null,
      });
      const lockedOuPath = buildOrganizationalUnitPath({
        name,
        parentPath: lockedParent?.ouPath ?? null,
      });
      await assertOrganizationalUnitIdentityIsAvailable(lockedClient, {
        distinguishedName,
        ouPath: lockedOuPath,
      });
      const unit = await transaction.organizationalUnit.create({
        data: {
          name,
          type: input.type,
          distinguishedName,
          ouPath: lockedOuPath,
          parentId: lockedParent?.id ?? null,
          company: normalizeOptionalOrganizationalUnitAttribute(input.company),
          department: normalizeOptionalOrganizationalUnitAttribute(input.department),
        },
      });
      await recordOrganizationalUnitChange(
        transaction as unknown as AuditLogWriteClient,
        {
          action: auditLogActions.organizationalUnitCreated,
          entityId: unit.id,
          organizationalUnitId: unit.id,
          actorUserId: context.actorUserId,
          requestId: context.requestId,
          metadata: {
            after: {
              name: unit.name,
              type: unit.type,
              distinguishedName: unit.distinguishedName,
              ouPath: unit.ouPath,
              parentId: unit.parentId,
              company: unit.company,
              department: unit.department,
            },
          },
        },
      );
      // W2.11: the new unit changes the (id, ouPath) catalogue every instance
      // caches; the bump commits with the row, so no reader can pair the new
      // path with the old revision.
      await bumpOrganizationalUnitCatalogRevision(transaction);
      return unit;
    });
    invalidateOrganizationalUnitScopeCache();
    return {
      ...toOrganizationalUnitResponse(created),
      children: [],
      users: [],
      userCount: 0,
    };
  } catch (error) {
    throwIfUniqueConstraintViolated(error);
    throw error;
  }
}
