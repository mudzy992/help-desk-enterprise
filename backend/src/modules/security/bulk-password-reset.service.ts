import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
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
import { bulkResetFailureEvent } from './security-observability';
import { LoginSecurityMetricsService } from '../authentication/security/login-security-metrics.service';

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

/*
  W2.51 (`BA-security-07`): the manifest is the operation's memory, so the retry policy is a
  constant of the contract, not a loop guard buried in code.
*/
/** Attempts for one durable block before the target is a dead letter. */
export const bulkResetTargetMaxAttempts = 3;
/** Accelerator (Redis revocation) attempts before it is given up on — the cutoff already holds. */
export const bulkResetAcceleratorMaxAttempts = 5;
/** How long a claimed target stays claimed; a crash is recovered after the lease expires. */
export const bulkResetClaimLeaseMs = 2 * 60 * 1000;
/** Reasons a target is not done, as codes only (never a message, an id or an address). */
export const bulkResetTargetErrors = {
  blockFailed: 'BLOCK_FAILED',
  blockExhausted: 'BLOCK_EXHAUSTED',
  acceleratorExhausted: 'ACCELERATOR_EXHAUSTED',
} as const;
export const bulkResetTargetStatuses = {
  pending: 'PENDING',
  running: 'RUNNING',
  blocked: 'BLOCKED',
  skipped: 'SKIPPED',
  failed: 'FAILED',
  deadLetter: 'DEAD_LETTER',
} as const;

/** Backoff before a failed block is retried: 15 s, 60 s, then 5 min (the last step repeats). */
export function bulkResetBackoffMs(attempt: number): number {
  const ladder = [15_000, 60_000, 300_000];
  return ladder[Math.min(Math.max(attempt - 1, 0), ladder.length - 1)]!;
}

/** PII-free handle an operator sees instead of the account id. */
export function bulkResetSubjectHash(runId: string, userId: string): string {
  return createHash('sha256').update(`bulk-reset:${runId}:${userId}`).digest('hex');
}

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
  /** W2.51: the durable operation this call started (or continued). */
  readonly operationId: string;
};

/**
 * W2.51 (`BA-security-07`): what an operator reads. `subjectHash` is a per-run digest of the
 * account id — enough to correlate with a ticket, never enough to be PII.
 */
export type BulkPasswordResetOperation = {
  readonly operationId: string;
  readonly status: BulkPasswordResetStatus | 'RUNNING';
  readonly createdAt: Date;
  readonly completedAt: Date | null;
  readonly counts: BulkPasswordResetResult;
  readonly targets: readonly {
    readonly subjectHash: string;
    readonly status: string;
    readonly attempts: number;
    readonly lastError: string | null;
  }[];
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
    /**
     * W2.66 (`BA-security-11`): failures used to reach the operator as prose in a
     * log line. They are now counted as well, so the rate is alarmable next to the
     * durable dead-letter rows that describe the same accounts.
     */
    @Optional() private readonly metrics?: LoginSecurityMetricsService,
  ) {}

  async execute(
    caller: { readonly subjectId: string; readonly sessionId: string | null },
    input: { readonly code?: string },
  ): Promise<BulkPasswordResetResult> {
    const stepUpMethod = await this.stepUpPolicy.assertConfirmed({
      caller,
      purpose: bulkPasswordResetStepUpPurpose,
      code: input.code,
      requireLocalSuperAdmin: true,
    });

    const targets = await this.listEligibleUsers();

    /*
      W2.51 (`BA-security-07`): the manifest is committed **before** the first block. From here on
      the operation survives a restart, a lost response or a crashed worker: the run row is
      `RUNNING`, every target is `PENDING`, and the resume dispatcher finishes whatever this call
      does not.
    */
    const runId = await this.createRun(caller.subjectId, stepUpMethod, targets);
    return this.processRun(runId);
  }

  /**
   * Writes the run and its per-target rows in one transaction. The hash is derived from the run id,
   * so two runs of the same account are not correlatable through the manifest.
   */
  private async createRun(
    actorUserId: string,
    stepUpMethod: string | null,
    targets: readonly { readonly id: string }[],
  ): Promise<string> {
    return this.prisma.$transaction(async (transaction) => {
      const run = await transaction.bulkPasswordResetRun.create({
        data: {
          status: 'RUNNING',
          actorUserId,
          stepUpMethod: stepUpMethod ?? null,
          eligibleUsers: targets.length,
        },
        select: { id: true },
      });
      if (targets.length > 0) {
        await transaction.bulkPasswordResetTarget.createMany({
          data: targets.map((target) => ({
            runId: run.id,
            userId: target.id,
            subjectHash: bulkResetSubjectHash(run.id, target.id),
            status: bulkResetTargetStatuses.pending,
          })),
        });
      }
      return run.id;
    });
  }

  /**
   * Drives one operation to a terminal state. Every step is idempotent: a target is claimed with a
   * conditional update (so two workers cannot both process it), the durable block is conditional
   * on the current state, and the run's counters are recomputed from the target rows rather than
   * accumulated — a resumed run therefore reports the same numbers as an uninterrupted one.
   */
  async processRun(runId: string): Promise<BulkPasswordResetResult> {
    const run = await this.prisma.bulkPasswordResetRun.findUnique({
      where: { id: runId },
      select: { id: true, actorUserId: true },
    });
    if (run === null) {
      throw new Error('BULK_RESET_OPERATION_NOT_FOUND');
    }

    for (;;) {
      const now = new Date();
      const due = await this.prisma.bulkPasswordResetTarget.findMany({
        where: {
          runId: run.id,
          nextAttemptAt: { lte: now },
          status: {
            in: [
              bulkResetTargetStatuses.pending,
              bulkResetTargetStatuses.failed,
              bulkResetTargetStatuses.running,
            ],
          },
        },
        orderBy: { id: 'asc' },
        take: 50,
        select: { id: true, userId: true, attempts: true },
      });
      if (due.length === 0) break;
      let progressed = false;
      for (const target of due) {
        const claimed = await this.prisma.bulkPasswordResetTarget.updateMany({
          where: {
            id: target.id,
            nextAttemptAt: { lte: now },
            status: {
              in: [
                bulkResetTargetStatuses.pending,
                bulkResetTargetStatuses.failed,
                bulkResetTargetStatuses.running,
              ],
            },
          },
          data: {
            status: bulkResetTargetStatuses.running,
            attempts: { increment: 1 },
            // The claim is a lease: a worker that dies leaves the row claimable again.
            nextAttemptAt: new Date(Date.now() + bulkResetClaimLeaseMs),
          },
        });
        if (claimed.count === 0) continue;
        progressed = true;
        await this.blockTarget(run.id, target.id, target.userId, target.attempts + 1);
      }
      if (!progressed) break;
    }

    await this.runAccelerators(run.id, run.actorUserId);
    return this.finalize(run.id);
  }

  /** One durable block, with its outcome written to the manifest in the same breath. */
  private async blockTarget(
    runId: string,
    targetId: string,
    userId: string,
    attempt: number,
  ): Promise<void> {
    const run = await this.prisma.bulkPasswordResetRun.findUnique({
      where: { id: runId },
      select: { actorUserId: true },
    });
    if (run === null) return;
    try {
      const block = await this.prisma.$transaction((transaction) =>
        this.blockWithinTransaction(transaction, userId, run.actorUserId),
      );
      if (!block.eligible) {
        /*
          W2.50 (`BA-security-06`): the account left the eligible set between the listing and its
          block. Touching it would be exactly the TOCTOU the finding describes.
        */
        await this.prisma.bulkPasswordResetTarget.update({
          where: { id: targetId },
          data: { status: bulkResetTargetStatuses.skipped, finishedAt: new Date(), lastError: null },
        });
        this.logger.warn(
          'bulk password reset: one target stopped being eligible before its block and was left untouched',
        );
        return;
      }
      await this.prisma.bulkPasswordResetTarget.update({
        where: { id: targetId },
        data: {
          status: bulkResetTargetStatuses.blocked,
          blockedAt: new Date(),
          finishedAt: new Date(),
          sessions: block.sessions,
          flagged: block.flagged,
          lastError: null,
          acceleratorPending: true,
        },
      });
    } catch {
      /*
        The transaction rolled back whole: no half-blocked account, and the target keeps working
        exactly as before. It is retried with a backoff and becomes a dead letter — visible to the
        operator — instead of disappearing into a log line.
      */
      const dead = attempt >= bulkResetTargetMaxAttempts;
      await this.prisma.bulkPasswordResetTarget.update({
        where: { id: targetId },
        data: {
          status: dead ? bulkResetTargetStatuses.deadLetter : bulkResetTargetStatuses.failed,
          lastError: dead ? bulkResetTargetErrors.blockExhausted : bulkResetTargetErrors.blockFailed,
          nextAttemptAt: dead ? new Date() : new Date(Date.now() + bulkResetBackoffMs(attempt)),
          ...(dead ? { finishedAt: new Date() } : {}),
        },
      });
      /*
        W2.66 (`BA-security-11`): the line names the durable rows it is about
        (`runId`, `targetId`), the failure class and the backlog, so it can be
        correlated with the manifest row and alarmed on — the old line carried
        only an attempt number.
      */
      this.logger.warn(
        bulkResetFailureEvent({
          failure: dead ? 'block-exhausted' : 'block-failed',
          runId,
          targetId,
          attempt,
          terminal: dead,
          backlog: await this.countBacklog(runId),
        }),
      );
      if (this.metrics !== undefined) void this.metrics.record('bulk-reset-failures');
    }
  }

  /**
   * W2.66 (`BA-security-11`): the backlog is the number of targets the run has not
   * finished. It is read only on a failure path, so the cost is paid when there is
   * something to explain, and it is the number an alarm threshold watches: a rising
   * backlog with a flat failure rate means a stuck run, not a flaky dependency.
   */
  private async countBacklog(runId: string): Promise<number> {
    try {
      return await this.prisma.bulkPasswordResetTarget.count({
        where: {
          runId,
          status: {
            in: [
              bulkResetTargetStatuses.pending,
              bulkResetTargetStatuses.running,
              bulkResetTargetStatuses.failed,
            ],
          },
        },
      });
    } catch {
      // Diagnostics must never turn a recorded failure into a thrown one.
      return -1;
    }
  }

  /**
   * The volatile half. `revokeAll` re-asserts the cutoff in Redis and marks the subject there; it is
   * an accelerator on top of committed state, so its failure is counted and retried, never thrown.
   */
  private async runAccelerators(runId: string, actorUserId: string): Promise<void> {
    const pending = await this.prisma.bulkPasswordResetTarget.findMany({
      where: { runId, status: bulkResetTargetStatuses.blocked, acceleratorPending: true },
      select: { id: true, userId: true, acceleratorAttempts: true },
      take: 50,
    });
    const accelerated: string[] = [];
    for (const target of pending) {
      try {
        await this.sessionRegistry.revokeAll({
          userId: target.userId,
          reason: 'admin',
          actorUserId,
        });
        await this.prisma.bulkPasswordResetTarget.update({
          where: { id: target.id },
          data: { acceleratorPending: false, acceleratorAttempts: { increment: 1 } },
        });
        accelerated.push(target.userId);
      } catch {
        const exhausted = target.acceleratorAttempts + 1 >= bulkResetAcceleratorMaxAttempts;
        await this.prisma.bulkPasswordResetTarget.update({
          where: { id: target.id },
          data: {
            acceleratorAttempts: { increment: 1 },
            acceleratorPending: !exhausted,
            lastError: exhausted ? bulkResetTargetErrors.acceleratorExhausted : null,
          },
        });
        this.logger.warn(
          bulkResetFailureEvent({
            failure: exhausted ? 'accelerator-exhausted' : 'accelerator-failed',
            runId,
            targetId: target.id,
            attempt: target.acceleratorAttempts + 1,
            terminal: exhausted,
            backlog: await this.countBacklog(runId),
          }),
        );
        if (this.metrics !== undefined) void this.metrics.record('bulk-reset-failures');
      }
    }
    // Best effort and never throwing: a stale authorization cache must not keep a blocked account
    // working, but a cache outage must not fail the action.
    if (accelerated.length > 0) {
      try {
        await this.principalContextInvalidator.invalidateUsers(accelerated);
      } catch {
        this.logger.warn(
          bulkResetFailureEvent({
            failure: 'cache-invalidation-failed',
            runId,
            // The invalidation covers a batch, not one durable row.
            targetId: '-',
            attempt: 1,
            terminal: false,
            backlog: await this.countBacklog(runId),
          }),
        );
        if (this.metrics !== undefined) void this.metrics.record('bulk-reset-failures');
      }
    }
  }

  /**
   * Recomputes the counters from the target rows (so a resumed run converges to the same numbers)
   * and settles the status. The audit entry is written once — on the transition to a terminal
   * state — and a terminal run is never rewritten.
   */
  private async finalize(runId: string): Promise<BulkPasswordResetResult> {
    // One read, one shape: every counter below is a function of these rows, so a resumed run and an
    // uninterrupted one cannot disagree about what happened.
    const rows = await this.prisma.bulkPasswordResetTarget.findMany({
      where: { runId },
      select: { status: true, flagged: true, sessions: true, acceleratorPending: true },
    });
    const countOf = (...statuses: string[]): number =>
      rows.filter((row) => statuses.includes(row.status)).length;
    const counts = {
      eligibleUsers: rows.length,
      changedUsers: rows.filter((row) => row.flagged).length,
      revokedSessions: rows.reduce((sum, row) => sum + row.sessions, 0),
      failedUsers: countOf(bulkResetTargetStatuses.failed, bulkResetTargetStatuses.deadLetter),
      skippedUsers: countOf(bulkResetTargetStatuses.skipped),
      pendingUsers: rows.filter((row) => row.acceleratorPending).length,
    };
    const unfinished = rows.some(
      (row) =>
        row.status === bulkResetTargetStatuses.pending ||
        row.status === bulkResetTargetStatuses.running ||
        row.status === bulkResetTargetStatuses.failed,
    );
    const status: BulkPasswordResetStatus | 'RUNNING' = unfinished
      ? 'RUNNING'
      : counts.failedUsers > 0 || counts.pendingUsers > 0
        ? 'PARTIAL'
        : 'COMPLETE';

    const run = await this.prisma.bulkPasswordResetRun.findUnique({
      where: { id: runId },
      select: { completedAt: true, status: true, actorUserId: true },
    });
    if (run !== null && run.completedAt === null && status !== 'RUNNING') {
      await this.prisma.bulkPasswordResetRun.update({
        where: { id: runId },
        data: { ...counts, status, completedAt: new Date() },
      });
      // One terminal entry per operation — a resumed run does not write a second one.
      await this.audit(runId, run.actorUserId, { ...counts, status });
    } else if (run !== null && run.completedAt === null) {
      await this.prisma.bulkPasswordResetRun.update({
        where: { id: runId },
        data: { ...counts, status },
      });
    }

    return { ...counts, status: status === 'RUNNING' ? 'PARTIAL' : status, operationId: runId };
  }

  /**
   * W2.51: the status an operator reads. PII-free by construction — no account id, no address, no
   * message text, only the per-run hash, a status and an attempt count.
   */
  async operation(operationId: string): Promise<BulkPasswordResetOperation | null> {
    const run = await this.prisma.bulkPasswordResetRun.findUnique({
      where: { id: operationId },
      select: {
        id: true,
        status: true,
        createdAt: true,
        completedAt: true,
        eligibleUsers: true,
        changedUsers: true,
        revokedSessions: true,
        failedUsers: true,
        pendingUsers: true,
        skippedUsers: true,
        targets: {
          orderBy: { subjectHash: 'asc' },
          select: { subjectHash: true, status: true, attempts: true, lastError: true },
        },
      },
    });
    if (run === null) return null;
    return {
      operationId: run.id,
      status: run.status as BulkPasswordResetStatus | 'RUNNING',
      createdAt: run.createdAt,
      completedAt: run.completedAt,
      counts: {
        eligibleUsers: run.eligibleUsers,
        changedUsers: run.changedUsers,
        revokedSessions: run.revokedSessions,
        failedUsers: run.failedUsers,
        pendingUsers: run.pendingUsers,
        skippedUsers: run.skippedUsers,
        status: run.status === 'COMPLETE' ? 'COMPLETE' : 'PARTIAL',
        operationId: run.id,
      },
      targets: run.targets,
    };
  }

  /** Recent operations, newest first — how an operator finds the run whose response was lost. */
  async recentOperations(limit = 10): Promise<readonly Omit<BulkPasswordResetOperation, 'targets'>[]> {
    const runs = await this.prisma.bulkPasswordResetRun.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(limit, 1), 50),
      select: {
        id: true,
        status: true,
        createdAt: true,
        completedAt: true,
        eligibleUsers: true,
        changedUsers: true,
        revokedSessions: true,
        failedUsers: true,
        pendingUsers: true,
        skippedUsers: true,
      },
    });
    return runs.map((run) => ({
      operationId: run.id,
      status: run.status as BulkPasswordResetStatus | 'RUNNING',
      createdAt: run.createdAt,
      completedAt: run.completedAt,
      counts: {
        eligibleUsers: run.eligibleUsers,
        changedUsers: run.changedUsers,
        revokedSessions: run.revokedSessions,
        failedUsers: run.failedUsers,
        pendingUsers: run.pendingUsers,
        skippedUsers: run.skippedUsers,
        status: run.status === 'COMPLETE' ? 'COMPLETE' : 'PARTIAL',
        operationId: run.id,
      },
    }));
  }

  /**
   * Called by the resume dispatcher. A run whose worker died stays `RUNNING`; its targets are
   * claimed again after the lease expires, so the operation finishes on its own.
   */
  async resumePending(limit = 5): Promise<number> {
    const staleBefore = new Date(Date.now() - 30_000);
    const runs = await this.prisma.bulkPasswordResetRun.findMany({
      where: { status: 'RUNNING', updatedAt: { lte: staleBefore } },
      orderBy: [{ createdAt: 'asc' }],
      take: Math.min(Math.max(limit, 1), 20),
      select: { id: true },
    });
    // `resumed` counts the operations this tick drove forward — an operation that still needs
    // another tick (a target inside its backoff window) is picked up again, not reported as done.
    let resumed = 0;
    for (const run of runs) {
      try {
        await this.processRun(run.id);
        resumed += 1;
      } catch (error) {
        this.logger.warn(
          `bulk password reset: resume failed for one operation reason=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    }
    return resumed;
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
    operationId: string,
    actorUserId: string,
    counts: Omit<BulkPasswordResetResult, 'eligibleUsers' | 'operationId'> & {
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
      /*
        W2.51: the operation id is the dedupe key, so a resumed run that reaches its terminal state
        after a crash still leaves exactly one aggregate entry — and a second one cannot be written
        even if two workers finalize at the same moment.
      */
      dedupeKey: `bulk-password-reset:${operationId}`,
    });
    if (outcome !== 'delivered') {
      this.logger.warn(
        `bulk password reset: audit entry ${outcome === 'pending' ? 'pending (durable intent)' : 'unavailable'}`,
      );
    }
  }
}
