import { invalidateActorGroupsCache } from '../../common/cache/scope-catalog-cache';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import { recordGroupChange } from './record-group-change';
import { assertGroupDeletable } from './assert-group-deletable';
import { loadGroupRecord } from './load-group-record';
import { lockGroupForDelete } from './lock-group-for-delete';
import type { GroupAuditContext } from './groups.types';
import type { GroupDeleteImpact } from './group-delete.types';
import { withGroupFallbackLock } from './with-group-fallback-lock';
import {
  bumpMemberAuthzVersions,
  scheduleGroupMembershipInvalidation,
  type GroupMembershipInvalidationInput,
} from './group-membership-invalidation';

export type GroupDeleteOutcome = {
  readonly affectedUserIds: readonly string[];
  /** Captured from the deleted record inside the committing transaction. */
  readonly organizationalUnitId: string;
  /** W2.12: what the delete detached or cascade-deleted, for the audit trail. */
  readonly impact: GroupDeleteImpact;
  /**
   * W2.43 (`BA-groups-08`): the versions this transaction committed for every
   * member, so the request path can notify them without bumping a second time.
   */
  readonly members: readonly GroupMembershipInvalidationInput[];
};

export type GroupDeleteDependencies = {
  /**
   * W2.43: when present, one durable `cache.invalidate.authz.group-membership`
   * message per member commits **with** the deletion. Optional for scripts and
   * unit constructions; production always injects it.
   */
  readonly cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>;
};

export async function deleteGroup(
  prisma: PrismaService,
  groupId: string,
  context: GroupAuditContext = { actorUserId: null, requestId: null },
  dependencies: GroupDeleteDependencies = {},
): Promise<GroupDeleteOutcome> {
  const outcome = await prisma.$transaction(async (transaction) => {
    const client = transaction as unknown as PrismaService;
    const group = await loadGroupRecord(client, groupId);
    /*
      W2.13: the inventory counts fallback groups, so a delete takes the same
      per-unit lock as setting one. W2.42 (`BA-groups-07`): *inside* that lock the
      group row is also locked before the inventory runs — the count alone does not
      stop a concurrent assignment, and `Ticket.assignedGroupId` is `SetNull`. See
      `lock-group-for-delete.ts`; the lock order stays OU (advisory) -> row, the same
      one `updateGroup` uses.
    */
    return withGroupFallbackLock(client, group.organizationalUnitId, async () => {
      await lockGroupForDelete(client, groupId);
      // Read again after the lock: members and flags are what the audit records, and
      // an assignment that committed while we waited must appear in the inventory.
      const locked = await loadGroupRecord(client, groupId);
      const impact = await assertGroupDeletable(client, locked);
      const memberUserIds = locked.members.map((member) => member.userId);
      await recordGroupChange(transaction as unknown as AuditLogWriteClient, {
        action: auditLogActions.groupDeleted,
        entityId: locked.id,
        actorUserId: context.actorUserId,
        requestId: context.requestId,
        organizationalUnitId: locked.organizationalUnitId,
        metadata: {
          before: {
            name: locked.name,
            key: locked.key,
            organizationalUnitId: locked.organizationalUnitId,
            isFallback: locked.isFallback,
            isProblemGroup: locked.isProblemGroup,
            isCabGroup: locked.isCabGroup,
            memberCount: memberUserIds.length,
            memberUserIds,
          },
          // W2.12: the audit answers "what disappeared with this group?" without a
          // database archaeology session afterwards.
          dependencies: {
            blocked: [] as readonly { kind: string; count: number }[],
            detached: impact.detached,
            cascaded: impact.cascaded,
          },
        },
      });
      /*
        W2.43 (`BA-groups-08`): the members lose access here, so the version bump
        that makes that loss final belongs to **this** transaction. Previously it
        happened after the commit, in a swallowed batch call: a crash between the
        two left every member's cached context valid and the membership gone. The
        durable message per member is scheduled with the same revision, so an
        unreachable Redis delays the pointer move and the socket notice instead of
        losing them.
      */
      const members = await bumpMemberAuthzVersions(transaction, memberUserIds);
      for (const member of members) {
        await scheduleGroupMembershipInvalidation(
          dependencies.cacheInvalidation,
          transaction,
          member,
        );
      }
      await transaction.group.delete({ where: { id: groupId } });
      return {
        affectedUserIds: memberUserIds,
        organizationalUnitId: locked.organizationalUnitId,
        impact,
        members,
      };
    });
  });
  invalidateActorGroupsCache();
  return outcome;
}
