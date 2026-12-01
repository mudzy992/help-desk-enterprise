import type { PrismaService } from '../../common/prisma/prisma.service';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { recordUserChange } from '../users/record-user-change';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { loadOrganizationalUnit } from './load-organizational-unit';
import {
  scheduleOrganizationalUnitPrincipalInvalidation,
  type OrganizationalUnitPrincipalPublishHook,
} from './organizational-unit-principal-invalidation';
import { organizationalUnitUserSelect } from './organizational-unit-user-select';
import { OrganizationalUnitError } from './organizational-unit.error';
import type {
  AssignUserOrganizationalUnitInput,
  OrganizationalUnitUserResponse,
} from './organizational-unit.types';
import type { OrganizationalUnitAuditContext } from './organizational-unit-delete.types';
import { toOrganizationalUnitUserResponse } from './to-organizational-unit-user-response';

/**
 * W2.60 (`BA-organizational-units-05`): moving a user between units changes the
 * context every authorization decision is made against, so the write itself now
 * commits the fence (`User.authzVersion`) and the durable notice instead of
 * leaving both to a post-commit call that swallowed its failures.
 */
export async function assignUserOrganizationalUnit(
  prisma: PrismaService,
  input: AssignUserOrganizationalUnitInput,
  context: OrganizationalUnitAuditContext = { actorUserId: null, requestId: null },
  publishPrincipals: OrganizationalUnitPrincipalPublishHook = async () => undefined,
  cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>,
): Promise<OrganizationalUnitUserResponse> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, organizationalUnitId: true },
  });
  if (user === null) {
    throw new OrganizationalUnitError('USER_NOT_FOUND');
  }
  if (input.organizationalUnitId !== null) {
    await loadOrganizationalUnit(prisma, input.organizationalUnitId);
  }
  const changesUnit = user.organizationalUnitId !== input.organizationalUnitId;
  const outcome = await prisma.$transaction(async (transaction) => {
    const result = await transaction.user.update({
      where: { id: input.userId },
      data: {
        organizationalUnitId: input.organizationalUnitId,
        // W2.60: the fence belongs to the write. A payload cached under the old
        // version can never be served again, because the loader compares it with
        // this column on every hit — no Redis, no invalidator, no retry needed
        // for that half.
        ...(changesUnit ? { authzVersion: { increment: 1 } } : {}),
      },
      select: { ...organizationalUnitUserSelect, authzVersion: true },
    });
    if (!changesUnit) {
      return { row: result, committed: [] };
    }
    await recordUserChange(transaction as unknown as AuditLogWriteClient, {
      action: auditLogActions.userUpdated,
      entityId: input.userId,
      actorUserId: context.actorUserId,
      requestId: context.requestId,
      organizationalUnitId: input.organizationalUnitId,
      metadata: {
        before: { organizationalUnitId: user.organizationalUnitId },
        after: { organizationalUnitId: input.organizationalUnitId },
      },
    });
    // W2.60: and the durable notice commits with it — an unreachable Redis or a
    // crashed process delays the tombstone instead of losing it.
    const fenced = [
      { userId: input.userId, authzVersion: result.authzVersion },
    ];
    await scheduleOrganizationalUnitPrincipalInvalidation(
      cacheInvalidation,
      transaction,
      fenced,
    );
    return { row: result, committed: fenced };
  });
  await publishPrincipals(outcome.committed);
  return toOrganizationalUnitUserResponse(outcome.row);
}
