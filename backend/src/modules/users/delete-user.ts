import type { PrismaService } from '../../common/prisma/prisma.service';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import {
  collectRatedArticleIdsOfUser,
  reconcileKnowledgeArticleRatings,
  type KnowledgeFeedbackClient,
} from '../knowledge-base/knowledge-feedback-rating';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import type { UserAuditContext, PrincipalInvalidationHook } from './users.types';
import { recordUserChange } from './record-user-change';
import { preserveChangeLogActorSubject } from '../change-log/preserve-change-log-actor';
import { userDeletedAuditMetadata } from './user-delete-audit';
import {
  userDeleteBlockers,
  userDeleteDependencyCountSelect,
} from './user-delete-dependencies';
import {
  bumpUserAuthzVersion,
  scheduleUserPrincipalInvalidation,
} from './user-principal-invalidation';
import { UsersError } from './users.error';
import {
  assertAnotherActiveSuperAdminExists,
  hasActiveSuperAdminRole,
  lockActiveSuperAdminInvariant,
} from './super-admin-invariant';

const closedTicketStatuses = ['RESOLVED', 'CLOSED', 'ARCHIVED'] as const;

export async function deleteUser(
  prisma: PrismaService,
  userId: string,
  invalidatePrincipal: PrincipalInvalidationHook = async () => {},
  context: UserAuditContext = { actorUserId: null, requestId: null },
  /** W2.44 (`BA-users-06`): durable principal invalidation, committed with the delete. */
  cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>,
): Promise<void> {
  let committedAuthzVersion: number | null = null;
  await prisma.$transaction(async (transaction) => {
    await lockActiveSuperAdminInvariant(transaction);
    const existing = await transaction.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        // W2.47: only the fingerprint input; the name is not read on the delete path any more.
        email: true,
        isActive: true,
        isLocalOnly: true,
        organizationalUnitId: true,
        _count: {
          select: {
            assignedTickets: { where: { status: { notIn: [...closedTicketStatuses] } } },
            requestedTickets: { where: { status: { notIn: [...closedTicketStatuses] } } },
            /*
              W2.46 (`BA-users-08`): every `Restrict` relation is counted in the same read, so the
              refusal is a domain answer with a per-relation inventory instead of a raw FK error
              halfway through the transaction.
            */
            ...userDeleteDependencyCountSelect(),
          },
        },
      },
    });
    if (existing === null) {
      throw new UsersError('USER_NOT_FOUND');
    }
    if (existing._count.assignedTickets > 0 || existing._count.requestedTickets > 0) {
      throw new UsersError('HAS_OPEN_TICKETS');
    }
    /*
      W2.46: open tickets are the actionable case and keep their own code; everything else that the
      database would refuse is reported the same way, before any write and before the audit entry.
    */
    /*
      W2.46: `Ticket.requesterId` is already counted (with a status filter) for the open-ticket
      check, so its total comes from its own query. Merging it here keeps one inventory while the
      two questions stay separate.
    */
    const totalRequestedTickets = await transaction.ticket.count({
      where: { requesterId: userId },
    });
    const blockers = userDeleteBlockers({
      ...existing._count,
      requestedTickets: totalRequestedTickets,
    });
    if (blockers.length > 0) {
      throw new UsersError('DELETE_RESTRICTED', { blockers });
    }
    if (
      existing.isActive &&
      (await hasActiveSuperAdminRole(transaction, existing.id))
    ) {
      await assertAnotherActiveSuperAdminExists(transaction, existing.id);
    }
    await recordUserChange(transaction as unknown as AuditLogWriteClient, {
      action: auditLogActions.userDeleted,
      entityId: existing.id,
      actorUserId: context.actorUserId,
      requestId: context.requestId,
      organizationalUnitId: existing.organizationalUnitId,
      /*
        W2.47 (`BA-users-09`): the deletion entry carries a keyed pseudonym instead of the name
        and the e-mail, plus the retention contract it falls under. `email` is read above only to
        compute the fingerprint — the value itself never reaches the audit chain.
      */
      metadata: userDeletedAuditMetadata({
        userId: existing.id,
        email: existing.email,
        isActive: existing.isActive,
        isLocalOnly: existing.isLocalOnly,
        organizationalUnitId: existing.organizationalUnitId,
      }),
    });
    // W7.81 (`BA-knowledge-base-07`): `KnowledgeFeedback.userId` is `onDelete: Cascade`, so the votes of this
    // account leave with it and the articles they rated would keep the removed ratings in `ratingCount` and
    // `ratingSum`. Collect the affected articles first, delete, then recompute their totals in the same
    // transaction — the removal and the repair commit together or not at all.
    const ratedArticleIds = await collectRatedArticleIdsOfUser(
      transaction as unknown as KnowledgeFeedbackClient,
      userId,
    );
    /*
      W2.44 (`BA-users-06`): after the delete there is no row left to bump, so the
      version moves **first** and the message is committed with it. The dispatcher
      then publishes `null` (the account is gone), which drops the cache pointer.
    */
    /*
      W3.73 (`BA-clog-09`): rows written before the actor snapshot existed carry
      only the foreign key that this delete is about to null. Copying the id into
      `actorSubject` first keeps "the same person did these rows" answerable; the
      copy runs in a named maintenance session because the log is append-only.
    */
    await preserveChangeLogActorSubject(
      transaction as unknown as Parameters<typeof preserveChangeLogActorSubject>[0],
      userId,
    );
    committedAuthzVersion = await bumpUserAuthzVersion(transaction, userId);
    await scheduleUserPrincipalInvalidation(cacheInvalidation, transaction, {
      userId,
      authzVersion: committedAuthzVersion ?? 1,
    });
    await transaction.user.delete({ where: { id: userId } });
    await reconcileKnowledgeArticleRatings(
      transaction as unknown as KnowledgeFeedbackClient,
      ratedArticleIds,
    );
  });
  // The row is gone, so the version cannot be bumped any more; the committed
  // message is what guarantees the pointer eventually goes, even if Redis is down.
  await invalidatePrincipal(userId, committedAuthzVersion ?? undefined);
}
