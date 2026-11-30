import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { SessionRegistryService } from '../authentication/security/session-registry.service';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import { PrivilegedAuditService } from '../../common/privileged-audit/privileged-audit.service';
import {
  bulkResetEligibleScalarWhere,
  bulkResetEligibleUserWhere,
  lockUserForBulkReset,
} from './bulk-reset-eligibility';
import { stepUpPurposes } from './step-up-purposes';
import { StepUpPolicyService } from './step-up-policy.service';

/*
  Paket 5.4.0-d (M5): the SuperAdmin "force every local account to change its
  password" action.

  What it does — and deliberately does not do:
    * it touches **no** password: no hash is read, written or generated and no
      temporary password is issued. It only raises `mustChangePassword`, so the
      next sign-in of every affected account is forced through the
      change-password screen (`AuthenticationService.completeLogin`);
    * it ends the authentication boundary of every eligible account **durably and
      first**: `tokensInvalidBefore`, `revokedAt`/`revokedReason` on every live
      `UserSession` row and the `mustChangePassword` flag are written in one
      transaction per target. Only afterwards does the Redis accelerator run, so
      a Redis outage cannot leave a target usable (W2.23, `BA-security-02`);
    * unlike W2.22's identity transitions it never deletes a second factor: a
      forced password change is not an identity change, so MFA stays enrolled;
    * it is idempotent and resumable: the flag write is conditional on
      `mustChangePassword = false`, and a repeat call still re-asserts the cutoff
      and revokes whatever sessions remain, so a run that ended `PARTIAL` is
      finished by running it again;
    * a partial run is never reported as a full success: `status` is `PARTIAL`
      with the per-target counters (`failedUsers` — not blocked, still usable;
      `pendingUsers` — blocked, accelerator pending), and the endpoint answers
      `202` instead of `200`;
    * the aggregate audit entry carries counts and the status only.
*/

/** Purpose-scoped step-up marker: a rate-limit marker can never be replayed here. */
// W2.48 (`BA-security-04`): the purpose is defined once, in the server registry.
export const bulkPasswordResetStepUpPurpose = stepUpPurposes.bulkPasswordReset;

/**
 * `COMPLETE` — every target is durably blocked *and* its accelerator ran.
 * `PARTIAL` — at least one target needs a repeat run; the HTTP answer is `202`.
 */
export type BulkPasswordResetStatus = 'COMPLETE' | 'PARTIAL';

export type BulkPasswordResetResult = {
  /** Local accounts the application really manages a password for (no SuperAdmin). */
  readonly eligibleUsers: number;
  /** Accounts whose flag actually flipped in this call (0 on a repeat call). */
  readonly changedUsers: number;
  /** Session rows revoked in this call, across every eligible account. */
  readonly revokedSessions: number;
  /**
   * Accounts the durable block could **not** be committed for. Their commit was
   * rolled back whole, so they keep their previous state and stay usable until a
   * repeat run succeeds — this is the count that must never be reported as 200.
   */
  readonly failedUsers: number;
  /**
   * W2.50 (`BA-security-06`): accounts that were on the eligibility list but left it before their
   * block — they became a SuperAdmin, were linked to a directory, deactivated or anonymized. They
   * were **not** touched, and nothing about them needs a repeat run.
   */
  readonly skippedUsers: number;
  /**
   * Accounts already blocked durably whose volatile half (Redis accelerator /
   * authorization-cache invalidation) failed. Not a security gap: the cutoff and
   * the revoked rows already deny every token.
   */
  readonly pendingUsers: number;
  readonly status: BulkPasswordResetStatus;
};

@Injectable()
export class BulkPasswordResetService {
  private readonly logger = new Logger(BulkPasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stepUpPolicy: StepUpPolicyService,
    private readonly sessionRegistry: SessionRegistryService,
    private readonly principalContextInvalidator: PrincipalContextInvalidator,
    private readonly privilegedAudit: PrivilegedAuditService,
  ) {}

  async execute(
    caller: { readonly subjectId: string; readonly sessionId: string | null },
    input: { readonly code?: string },
  ): Promise<BulkPasswordResetResult> {
    await this.stepUpPolicy.assertConfirmed({
      caller,
      purpose: bulkPasswordResetStepUpPurpose,
      code: input.code,
      requireLocalSuperAdmin: true,
    });

    const targets = await this.listEligibleUsers();

    /*
      Phase 1 — the enforcement half, per target, in its own transaction. This is
      the order the finding asks for: the boundary moves before any registry
      cleanup, so an injected registry outage can only leave the *accelerator*
      behind, never a usable session.
    */
    let changedUsers = 0;
    let revokedSessions = 0;
    let failedUsers = 0;
    let skippedUsers = 0;
    const blocked: string[] = [];
    for (const target of targets) {
      try {
        const block = await this.prisma.$transaction((transaction) =>
          this.blockWithinTransaction(transaction, target.id, caller.subjectId),
        );
        if (!block.eligible) {
          /*
            W2.50 (`BA-security-06`): the account left the eligible set between the list and its
            block. Touching it would be exactly the TOCTOU the finding describes, so it is counted
            and left alone.
          */
          skippedUsers += 1;
          this.logger.warn(
            'bulk password reset: one target stopped being eligible before its block and was left untouched',
          );
          continue;
        }
        changedUsers += block.flagged ? 1 : 0;
        revokedSessions += block.sessions;
        blocked.push(target.id);
      } catch {
        // The transaction rolled back whole: no half-blocked account, and the
        // target keeps working exactly as before — which is why it is counted
        // separately from a failed accelerator.
        failedUsers += 1;
        this.logger.warn(
          'bulk password reset: durable block failed for one account and was rolled back; it stays usable until a repeat run',
        );
      }
    }

    /*
      Phase 2 — the volatile half. `revokeAll` re-asserts the cutoff in Redis and
      marks the subject there; it is an accelerator on top of the committed state
      and its failure is counted, never thrown.
    */
    let pendingUsers = 0;
    for (const userId of blocked) {
      try {
        await this.sessionRegistry.revokeAll({
          userId,
          reason: 'admin',
          actorUserId: caller.subjectId,
        });
      } catch {
        pendingUsers += 1;
        this.logger.warn(
          'bulk password reset: accelerated revocation failed for one account; its durable cutoff already denies every token',
        );
      }
    }

    // Best effort and never throwing: a stale authorization cache must not keep
    // a blocked account working, but a cache outage must not fail the action.
    try {
      await this.principalContextInvalidator.invalidateUsers(blocked);
    } catch {
      this.logger.warn(
        'bulk password reset: authorization cache invalidation failed; the durable cutoff is already committed',
      );
    }

    // Honest terminal state: anything that needs a repeat run is `PARTIAL`, and the
    // controller answers 202 for it. Only a run where every target is blocked and
    // every accelerator ran is a `COMPLETE` (200).
    const status: BulkPasswordResetStatus =
      failedUsers === 0 && pendingUsers === 0 ? 'COMPLETE' : 'PARTIAL';
    const result: BulkPasswordResetResult = {
      eligibleUsers: targets.length,
      changedUsers,
      revokedSessions,
      failedUsers,
      skippedUsers,
      pendingUsers,
      status,
    };
    await this.audit(caller.subjectId, result);
    return result;
  }

  /**
   * The durable block for one target: cutoff, live session rows and the flag, all
   * on the caller's transaction client. Nothing here deletes a factor — a forced
   * password change must not cost the user their MFA enrolment (W2.22's
   * `cutAccountCredentials` is for identity transitions, not for this action).
   */
  private async blockWithinTransaction(
    transaction: Prisma.TransactionClient,
    userId: string,
    actorUserId: string,
  ): Promise<{ readonly eligible: boolean; readonly flagged: boolean; readonly sessions: number }> {
    const now = new Date();
    /*
      W2.50 (`BA-security-06`): the list this run started from is a snapshot, not a promise. The row
      is locked first, then the eligibility predicate is re-read inside the transaction — a grant
      that committed in between is visible here (skip the account), and one that races us waits on
      the row lock and applies after the commit.
    */
    if (!(await lockUserForBulkReset(transaction, userId))) {
      return { eligible: false, flagged: false, sessions: 0 };
    }
    const current = await transaction.user.findFirst({
      where: { AND: [{ id: userId }, bulkResetEligibleUserWhere] },
      select: { id: true, mustChangePassword: true },
    });
    if (current === null) {
      return { eligible: false, flagged: false, sessions: 0 };
    }
    // Conditional flag write: a repeat call (or a racing caller) cannot flip the
    // same account twice and reports 0 changed users honestly. The eligibility
    // predicate travels with the write too, so a change that landed since the lock
    // is never overwritten.
    const flagged = await transaction.user.updateMany({
      where: { AND: [{ id: userId, mustChangePassword: false }, bulkResetEligibleScalarWhere] },
      data: { mustChangePassword: true },
    });
    // One statement sets the legacy-token cutoff and drops any `exceptJti` left
    // behind by another flow — after a forced reset there is no exception. It runs
    // on a repeat call as well, so a `PARTIAL` run is finished by running it again.
    await transaction.user.updateMany({
      where: { AND: [{ id: userId }, bulkResetEligibleScalarWhere] },
      data: { tokensInvalidBefore: now, tokensInvalidBeforeExceptJti: null },
    });
    const sessions = await transaction.userSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now, revokedReason: 'admin', revokedByUserId: actorUserId },
    });
    return { eligible: true, flagged: flagged.count === 1, sessions: sessions.count };
  }

  /**
   * Accounts the application itself manages a local password for, minus every
   * SuperAdmin. Defence in depth: `isLocalOnly` **and** a stored hash **and**
   * no Entra/directory identity **and** no anonymization mark must all hold.
   */
  private async listEligibleUsers(): Promise<
    readonly { readonly id: string; readonly mustChangePassword: boolean }[]
  > {
    /*
      W2.50 (`BA-security-06`): the SuperAdmin exclusion is part of the query, not a filter applied
      after it — the same predicate the transaction re-checks (`bulkResetEligibleUserWhere`).
    */
    const candidates = await this.prisma.user.findMany({
      where: bulkResetEligibleUserWhere,
      select: {
        id: true,
        mustChangePassword: true,
      },
    });
    return candidates.map((user) => ({ id: user.id, mustChangePassword: user.mustChangePassword }));
  }

  /**
   * One aggregate entry. Only counts and the status — never a password, a user id
   * list, an e-mail, an IP, a directory identifier, a TOTP code or an assertion.
   */
  private async audit(
    actorUserId: string,
    counts: Omit<BulkPasswordResetResult, 'eligibleUsers'> & {
      readonly eligibleUsers: number;
    },
  ): Promise<void> {
    /*
      W2.24 (`BA-security-03`): this used to be a swallowed try/catch. It is now a
      durable intent — the audit entry lands right away in the healthy case, and
      otherwise a replay delivers it (exactly one entry), so an emergency run can
      never end up without its forensic record. The run status does not change:
      the audit is evidence, not part of the revocation itself.
    */
    const outcome = await this.privilegedAudit.record({
      action: auditLogActions.authAdminBulkPasswordReset,
      entityType: auditLogEntityTypes.user,
      entityId: actorUserId,
      actorUserId,
      metadata: {
        eligibleUsers: counts.eligibleUsers,
        changedUsers: counts.changedUsers,
        revokedSessions: counts.revokedSessions,
        failedUsers: counts.failedUsers,
        skippedUsers: counts.skippedUsers,
        pendingUsers: counts.pendingUsers,
        status: counts.status,
      } as never,
      // One run = one event; a repeat is a new run with its own numbers.
      dedupeKey: `bulk-password-reset:${actorUserId}:${Date.now().toString(36)}:${Math.random()
        .toString(36)
        .slice(2, 10)}`,
    });
    if (outcome !== 'delivered') {
      this.logger.warn(
        `bulk password reset: audit entry ${outcome === 'pending' ? 'pending (durable intent)' : 'unavailable'}`,
      );
    }
  }
}
