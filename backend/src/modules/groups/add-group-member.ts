import { invalidateActorGroupsCache } from '../../common/cache/scope-catalog-cache';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import {
  groupMemberIneligibilityReason,
  type GroupMemberEligibilityRow,
} from './group-member-eligibility';
import { GroupsError } from './groups.error';
import type { GroupAuditContext, PrincipalInvalidationHook } from './groups.types';
import { loadGroupRecord } from './load-group-record';
import { recordGroupChange } from './record-group-change';
import { scheduleGroupMembershipInvalidation } from './group-membership-invalidation';
import type { GroupResponse } from './groups.types';
import { toGroupResponse } from './to-group-response';

export async function addGroupMember(
  prisma: PrismaService,
  groupId: string,
  userId: string,
  invalidatePrincipal: PrincipalInvalidationHook = async () => {},
  context: GroupAuditContext = { actorUserId: null, requestId: null },
  /**
   * W2.43 (`BA-groups-08`): when present, the durable notice for this member
   * commits with the membership row instead of riding a best-effort call.
   */
  cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>,
): Promise<GroupResponse> {
  const group = await loadGroupRecord(prisma, groupId);
  /*
    W2.39 (`BA-groups-04`): lifecycle kolone se čitaju uz `id`, jer grupa nosi
    dozvole — neaktivan račun u grupi je latentni grant koji se aktivira samom
    reaktivacijom. Odbijanje ovdje daje jasnu poruku prije ijednog upisa; isto
    pravilo se ponavlja unutar transakcije (vidi dolje), gdje je i obavezujuće.
  */
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      isActive: true,
      anonymizedAt: true,
      directoryDeactivatedAt: true,
    },
  });
  if (user === null) {
    throw new GroupsError('USER_NOT_FOUND');
  }
  const preflightReason = groupMemberIneligibilityReason(user as GroupMemberEligibilityRow);
  if (preflightReason !== null) {
    throw new GroupsError('USER_NOT_ELIGIBLE', 'USER_NOT_ELIGIBLE', [], {
      reason: preflightReason,
    });
  }
  const existing = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId } },
    select: { id: true },
  });
  if (existing !== null) {
    throw new GroupsError('MEMBER_ALREADY_EXISTS');
  }
  /*
    W2.25 (`BA-groups-02`): the actor's `authzVersion` is bumped **inside** the
    transaction that adds the membership. Two consequences: the shared authorization
    cache key moves with the change (no window where the row is committed and the
    version is not), and the request path can prove a cached membership snapshot is
    fresh without any extra query. Only the pointer move and the socket notice are
    left for after the commit.
  */
  const { authzVersion } = await prisma.$transaction(async (transaction) => {
    await transaction.groupMember.create({ data: { groupId, userId } });
    await recordGroupChange(transaction as unknown as AuditLogWriteClient, {
      action: auditLogActions.groupMemberAdded,
      entityId: groupId,
      actorUserId: context.actorUserId,
      requestId: context.requestId,
      organizationalUnitId: group.organizationalUnitId,
      metadata: { userId, membership: 'added' },
    });
    /*
      W2.39: `UPDATE` na `User` redu je istovremeno i zaključavanje i provjera.
      Ako je račun u međuvremenu deaktiviran/anonimizovan, ovdje se to vidi na
      **pročitanom redu poslije upisa**, pa se transakcija odbija i članstvo se ne
      commit-uje. `throw` unutar `$transaction` poništava i `groupMember.create` i
      audit zapis i bump verzije.
    */
    const updated = await transaction.user.update({
      where: { id: userId },
      data: { authzVersion: { increment: 1 } },
      select: {
        authzVersion: true,
        isActive: true,
        anonymizedAt: true,
        directoryDeactivatedAt: true,
      },
    });
    const committedReason = groupMemberIneligibilityReason(
      updated as GroupMemberEligibilityRow,
    );
    if (committedReason !== null) {
      throw new GroupsError('USER_NOT_ELIGIBLE', 'USER_NOT_ELIGIBLE', [], {
        reason: committedReason,
      });
    }
    /*
      W2.43: the new grant is only final if every instance stops trusting the old
      payload. The message carries the version this transaction just committed, and
      rolls back with it if the transaction does.
    */
    await scheduleGroupMembershipInvalidation(cacheInvalidation, transaction, {
      userId,
      authzVersion: updated.authzVersion,
    });
    return { authzVersion: updated.authzVersion };
  });
  invalidateActorGroupsCache();
  await invalidatePrincipal(userId, authzVersion);
  return toGroupResponse(await loadGroupRecord(prisma, groupId));
}
