import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { PrincipalContextInvalidator } from '../../../common/principal-context/principal-context-invalidator.service';
import { auditLogActions, auditLogEntityTypes } from '../../audit-log/audit-log.constants';
import { recordAuditEntry } from '../../audit-log/record-audit-entry';
import { authorizationRoleKeys } from '../../authorization/authorization.constants';
import {
  hasSuperAdminRole,
  lockActiveSuperAdminInvariant,
} from '../../users/super-admin-invariant';
import { TICKET_ATTACHMENT_STORAGE } from '../../tickets/attachments/attachment-storage.token';
import type { TicketAttachmentStorage } from '../../tickets/attachments/attachments.types';
import { PrivacyConfigurationLoader } from '../privacy-configuration.loader';
import {
  anonymizationBlockReasons,
  privacyErrorCodes,
  privacyLimits,
  type AnonymizationBlockReason,
  type ErasureStatus,
} from '../privacy.constants';
import { PrivacyError } from '../privacy.error';
import { evaluateAnonymizationBlockers } from './anonymization-blockers';
import { AnonymizationExecutor, type AnonymizationPreview } from './anonymization-executor';
import { redactAuditForSubject } from './audit-redaction';
import { createPseudonym, type Pseudonym } from './pseudonym';
import { scrubAssetTransferSnapshots } from '../../assets/transfers/asset-transfers.service';
import type { AssetTransferSnapshotScrubResult } from '../../assets/transfers/asset-transfers.service';
import { purgePendingAssetTransferFiles } from '../../assets/transfers/purge-asset-transfer-files';
import { createTextScrubber, type TextScrubber } from './text-scrubber';
import { computeTombstones, readTombstoneKey } from './tombstones';
import {
  clampPrivacyLimit,
  decodePrivacyCursor,
  privacyCursorWhere,
  toPrivacyPage,
  type PrivacyPage,
  type PrivacyPageQuery,
} from '../listing/privacy-page';
import {
  ErasureLedgerBrokenError,
  ErasureLedgerLockedError,
  PRIVACY_ERASURE_LEDGER,
  type ErasureLedger,
} from './erasure-ledger';
import {
  erasureStepKeys,
  mergeStepDetails,
  runErasureSaga,
  type ErasureOutcome,
} from './erasure-manifest';
import { ErasureStepJournal } from './erasure-step-journal';

type AssetTransferAnonymizationResult = AssetTransferSnapshotScrubResult & {
  readonly textReplacements: number;
};

export const INBOUND_RAW_STORE = Symbol('PRIVACY_INBOUND_RAW_STORE');

export type AnonymizationCandidate = {
  readonly id: string;
  readonly displayName: string;
  readonly email: string;
  readonly inactiveSince: string;
  readonly deactivatedBy: 'directory' | 'admin';
  readonly requestedTickets: number;
};

export type ErasureView = {
  readonly id: string;
  readonly userId: string;
  readonly pseudonym: string;
  readonly status: ErasureStatus;
  readonly deleteOwnAttachments: boolean;
  readonly requestId: string | null;
  readonly preview: AnonymizationPreview | null;
  readonly report: Record<string, unknown> | null;
  readonly error: string | null;
  readonly requestedByUserId: string | null;
  readonly approvedByUserId: string | null;
  readonly approvalDeadline: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
  /**
   * W3.13 (`BA-privacy-02`): the durable per-phase manifest. Present on the detail
   * read; `null` in the list, which stays a light index.
   */
  readonly steps: readonly ErasureStepView[] | null;
};

export type ErasureStepView = {
  readonly stepKey: string;
  readonly status: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly detail: Record<string, unknown> | null;
};

export type SubjectAssessment = {
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly blockers: readonly AnonymizationBlockReason[];
  readonly preview: AnonymizationPreview | null;
  readonly requireSecondApprover: boolean;
  readonly deleteOwnAttachmentsDefault: boolean;
};

const openStatuses: ErasureStatus[] = ['PENDING_APPROVAL', 'QUEUED', 'RUNNING', 'PARTIAL'];
/** A phase that failed this many times waits for an operator instead of the worker. */
export const erasureStepMaxAttempts = 3;
const principalInvalidationTimeoutMs = 5_000;
const erasureSelect = {
  id: true,
  userId: true,
  pseudonym: true,
  status: true,
  deleteOwnAttachments: true,
  requestId: true,
  preview: true,
  report: true,
  error: true,
  requestedByUserId: true,
  approvedByUserId: true,
  approvalDeadline: true,
  createdAt: true,
  completedAt: true,
} as const;

type ErasureRecord = {
  readonly id: string;
  readonly userId: string;
  readonly pseudonym: string;
  readonly status: string;
  readonly deleteOwnAttachments: boolean;
  readonly requestId: string | null;
  readonly preview: unknown;
  readonly report: unknown;
  readonly error: string | null;
  readonly requestedByUserId: string | null;
  readonly approvedByUserId: string | null;
  readonly approvalDeadline: Date | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
};

/**
 * Paket 2.6 (§6): anonymization of former employees — shared by the API
 * (candidates, assessment) and the worker (execution).
 */
@Injectable()
export class AnonymizationService {
  private readonly logger = new Logger(AnonymizationService.name);
  private readonly executor: AnonymizationExecutor;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configurationLoader: PrivacyConfigurationLoader,
    @Inject(TICKET_ATTACHMENT_STORAGE) private readonly attachmentStorage: TicketAttachmentStorage,
    @Optional() @Inject(PRIVACY_ERASURE_LEDGER) private readonly ledger?: ErasureLedger,
    @Optional()
    @Inject(PrincipalContextInvalidator)
    private readonly principalContextInvalidator?: Pick<
      PrincipalContextInvalidator,
      'notifyUserChanged'
    >,
  ) {
    this.executor = new AnonymizationExecutor(prisma);
  }

  /**
   * Deactivated at least `candidateAfterDays` ago, not anonymized, no legal hold.
   * W3.54 (`BA-privacy-11`): `updatedAt asc, id asc` with a keyset cursor, so the
   * candidate register is not capped at the first two hundred people.
   */
  async candidates(
    now: Date = new Date(),
    page: PrivacyPageQuery = {},
  ): Promise<PrivacyPage<AnonymizationCandidate>> {
    const configuration = await this.configurationLoader.load();
    const before = new Date(now.getTime() - configuration.candidateAfterDays * 86_400_000);
    const limit = clampPrivacyLimit(page.limit);
    const cursor = decodePrivacyCursor(page.cursor);
    const baseWhere = {
      isActive: false,
      anonymizedAt: null,
      legalHoldAt: null,
      OR: [
        { directoryDeactivatedAt: { lte: before } },
        { directoryDeactivatedAt: null, updatedAt: { lte: before } },
      ],
    };
    const rows = await this.prisma.user.findMany({
      where: { AND: [baseWhere, privacyCursorWhere('updatedAt', cursor, 'asc')] },
      select: {
        id: true,
        displayName: true,
        email: true,
        directoryDeactivatedAt: true,
        updatedAt: true,
        _count: { select: { requestedTickets: true } },
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const total = await this.prisma.user.count({ where: baseWhere });
    // The cursor is built from the stored sort key (`updatedAt`), the view only
    // carries the display form of it.
    const result = toPrivacyPage({
      rows,
      limit,
      total,
      cursorOf: (row) => ({ k: row.updatedAt.toISOString(), id: row.id }),
    });
    return {
      ...result,
      items: result.items.map((row) => ({
        id: row.id,
        displayName: row.displayName,
        email: row.email,
        inactiveSince: (row.directoryDeactivatedAt ?? row.updatedAt).toISOString(),
        deactivatedBy: row.directoryDeactivatedAt === null ? 'admin' : 'directory',
        requestedTickets: row._count.requestedTickets,
      })),
    };
  }

  async blockers(userId: string, actorUserId: string | null): Promise<AnonymizationBlockReason[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        isActive: true,
        anonymizedAt: true,
        legalHoldAt: true,
        directoryObjectGuid: true,
        directoryDeactivatedAt: true,
        userRoles: { select: { role: { select: { key: true } } } },
      },
    });
    if (user === null) throw new PrivacyError(privacyErrorCodes.notFound);
    const [otherActiveAdmins, openAssignedTickets, exports, erasures] = await Promise.all([
      this.prisma.user.count({
        where: {
          id: { not: userId },
          isActive: true,
          userRoles: { some: { role: { key: { in: [authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin] } } } },
        },
      }),
      this.prisma.ticket.count({
        where: { assignedUserId: userId, status: { notIn: ['RESOLVED', 'CLOSED', 'ARCHIVED'] } },
      }),
      this.prisma.privacyExport.count({ where: { subjectUserId: userId, status: { in: ['QUEUED', 'RUNNING'] } } }),
      this.prisma.privacyErasure.count({ where: { userId, status: { in: openStatuses } } }),
    ]);
    return evaluateAnonymizationBlockers({
      isActive: user.isActive,
      anonymizedAt: user.anonymizedAt,
      legalHoldAt: user.legalHoldAt,
      directoryObjectGuid: user.directoryObjectGuid,
      directoryDeactivatedAt: user.directoryDeactivatedAt,
      roleKeys: user.userRoles.map((row) => row.role.key),
      otherActiveAdmins,
      openAssignedTickets,
      exportInProgress: exports > 0,
      erasureInProgress: erasures > 0,
      isSelf: actorUserId === userId,
    });
  }

  /** §6.1 korak 3: blockers and a dry run (counts, replacements, three examples). */
  async assess(userId: string, actorUserId: string): Promise<SubjectAssessment> {
    const configuration = await this.configurationLoader.load();
    const blockers = await this.blockers(userId, actorUserId);
    const subject = await this.loadSubject(userId);
    const preview = blockers.includes(anonymizationBlockReasons.alreadyAnonymized)
      ? null
      : await this.executor.preview({
          userId,
          email: subject.email,
          replacement: previewReplacement,
          scrubber: subject.scrubberFor(previewReplacement),
          deleteOwnAttachments: false,
        });
    return {
      userId,
      displayName: subject.displayName,
      email: subject.email,
      blockers,
      preview,
      requireSecondApprover: configuration.requireSecondApprover,
      deleteOwnAttachmentsDefault: configuration.deleteOwnAttachmentsDefault,
    };
  }

  async preview(userId: string): Promise<AnonymizationPreview> {
    const subject = await this.loadSubject(userId);
    return this.executor.preview({
      userId,
      email: subject.email,
      replacement: previewReplacement,
      scrubber: subject.scrubberFor(previewReplacement),
      deleteOwnAttachments: false,
    });
  }

  /** A pseudonym tag not used by an earlier erasure (4 hex, 6 after collisions). */
  async allocatePseudonym(): Promise<Pseudonym> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = createPseudonym(attempt);
      const taken = await this.prisma.privacyErasure.count({ where: { pseudonym: candidate.displayName } });
      if (taken === 0) return candidate;
    }
    throw new Error('pseudonym_allocation_failed');
  }

  async listErasures(
    page: PrivacyPageQuery & { readonly status?: string } = {},
  ): Promise<PrivacyPage<ErasureView>> {
    const limit = clampPrivacyLimit(page.limit);
    const cursor = decodePrivacyCursor(page.cursor);
    const baseWhere = page.status === undefined ? {} : { status: page.status };
    const [rows, total, backlog] = await Promise.all([
      this.prisma.privacyErasure.findMany({
        where: { AND: [baseWhere, privacyCursorWhere('createdAt', cursor, 'desc')] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: erasureSelect,
      }) as Promise<ErasureRecord[]>,
      this.prisma.privacyErasure.count({ where: baseWhere }),
      this.prisma.privacyErasure.count({
        where: { status: { in: ['PENDING_APPROVAL', 'QUEUED', 'RUNNING', 'PARTIAL'] } },
      }),
    ]);
    return toPrivacyPage({
      rows: rows.map((row) => toErasureView(row)),
      limit,
      total,
      backlog,
      cursorOf: (view) => ({ k: view.createdAt, id: view.id }),
    });
  }

  async getErasure(id: string): Promise<ErasureView> {
    const row = (await this.prisma.privacyErasure.findUnique({ where: { id }, select: erasureSelect })) as ErasureRecord | null;
    if (row === null) throw new PrivacyError(privacyErrorCodes.notFound);
    const steps = await this.prisma.privacyErasureStep.findMany({
      where: { erasureId: id },
      select: {
        stepKey: true,
        status: true,
        attempts: true,
        error: true,
        startedAt: true,
        finishedAt: true,
        detail: true,
      },
      orderBy: { startedAt: 'asc' },
    });
    return toErasureView(row, steps);
  }

  /** Worker: approvals past their deadline are cancelled; forgotten or crashed jobs are resumed. */
  async maintain(now: Date = new Date()): Promise<ErasureView[]> {
    await this.prisma.privacyErasure.updateMany({
      where: { status: 'PENDING_APPROVAL', approvalDeadline: { lt: now } },
      data: { status: 'CANCELLED', error: 'approval_expired' },
    });
    /*
      W3.13 (`BA-privacy-02`): a `PARTIAL` erasure is resumed like a stale run, but
      only while the failed phase is under `erasureStepMaxAttempts` — a phase that
      keeps failing waits for an operator instead of burning the worker forever.
    */
    const candidates = await this.prisma.privacyErasure.findMany({
      where: {
        OR: [
          { status: 'QUEUED', updatedAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
          { status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - privacyLimits.staleJobMs) } },
          { status: 'PARTIAL' },
        ],
      },
      select: { id: true, status: true },
      take: 10,
    });
    const pending: { id: string }[] = [];
    for (const candidate of candidates) {
      if (candidate.status !== 'PARTIAL') {
        pending.push({ id: candidate.id });
        continue;
      }
      const failedSteps = await this.prisma.privacyErasureStep.findMany({
        where: { erasureId: candidate.id, status: 'FAILED' },
        select: { attempts: true },
      });
      const attempts = failedSteps.reduce((max, step) => Math.max(max, step.attempts), 0);
      if (attempts < erasureStepMaxAttempts) pending.push({ id: candidate.id });
    }
    const finished: ErasureView[] = [];
    for (const row of pending) {
      const view = await this.execute(row.id).catch((error: unknown) => {
        this.logger.warn(`privacy_erasure_resume_failed erasure=${row.id} reason=${errorText(error)}`);
        return null;
      });
      if (view !== null) finished.push(view);
    }
    return finished;
  }

  /**
   * Worker: runs one erasure through its durable phase manifest.
   *
   * W3.13 (`BA-privacy-02`): the run no longer guesses. Each phase is recorded
   * before it starts and closed after it; a resumed run skips the closed phases
   * and continues at the open one. The erasure may claim `COMPLETED` only when
   * every phase — including `reconcile`, which re-reads the cheapest "is anything
   * still there" counters — has closed. A failure after at least one closed phase
   * is `PARTIAL`: the record names the phase that failed, the retry continues from
   * it, and an operator reads exactly what was and was not erased.
   */
  async execute(erasureId: string, now: Date = new Date()): Promise<ErasureView | null> {
    const claimed = await this.prisma.privacyErasure.updateMany({
      where: {
        id: erasureId,
        OR: [
          { status: 'QUEUED' },
          { status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - privacyLimits.staleJobMs) } },
          // A `PARTIAL` erasure is owed a retry; the phase counter bounds it.
          { status: 'PARTIAL' },
        ],
      },
      data: { status: 'RUNNING', startedAt: now, error: null },
    });
    if (claimed.count === 0) return null;
    const erasure = (await this.prisma.privacyErasure.findUniqueOrThrow({
      where: { id: erasureId },
      select: erasureSelect,
    })) as ErasureRecord;

    const journal = new ErasureStepJournal(this.prisma);
    const subject = await this.loadSubject(erasure.userId);
    const scrubber = subject.scrubberFor(erasure.pseudonym);
    const tombstoneKey = readTombstoneKey();

    /*
      What a phase needs from the ones before it. On a fresh run these are filled
      while the saga walks; on a resumed run they come from the closed rows, so a
      phase that already ran in an earlier process is not asked to run again just
      to hand its numbers forward.
    */
    let report: Record<string, number> = {};
    let auditCounts: Record<string, number> = {};
    let pausedScheduleIds: readonly string[] = [];

    const saga = await runErasureSaga({
      store: journal,
      erasureId,
      handlers: {
        guard: async () => {
          const blockers = (await this.blockers(erasure.userId, null)).filter(
            (reason) => reason !== anonymizationBlockReasons.erasureInProgress,
          );
          if (blockers.includes(anonymizationBlockReasons.alreadyAnonymized)) {
            throw new Error('already_anonymized');
          }
          if (blockers.length > 0) throw new Error(`blocked:${blockers.join(',')}`);
          if (tombstoneKey === null) throw new Error('tombstone_key_missing');
          // The preflight snapshot: what this run believes it will touch.
          const scope = await this.executor.ticketScope(erasure.userId);
          return {
            scrubTickets: scope.scrub.length,
            heldTickets: scope.held.length,
            deleteOwnAttachments: erasure.deleteOwnAttachments,
          };
        },
        content: async () => {
          const result = await this.executor.execute({
            userId: erasure.userId,
            email: subject.email,
            replacement: erasure.pseudonym,
            scrubber,
            deleteOwnAttachments: erasure.deleteOwnAttachments,
          });
          report = { ...result.counts };
          pausedScheduleIds = result.pausedScheduleIds;
          return { counts: result.counts, pausedScheduleIds: [...result.pausedScheduleIds] };
        },
        audit: async () => {
          if (tombstoneKey === null) throw new Error('tombstone_key_missing');
          const scope = await this.executor.ticketScope(erasure.userId);
          const tombstones = computeTombstones(tombstoneKey, {
            email: subject.email,
            directoryObjectGuid: subject.directoryObjectGuid,
            entraObjectId: subject.entraObjectId,
          });
          const audit = await redactAuditForSubject(this.prisma, {
            userId: erasure.userId,
            email: subject.email,
            ticketIds: scope.scrub,
            scrubber,
            erasureId,
            actorUserId: erasure.requestedByUserId,
            fingerprints: tombstones,
          });
          auditCounts = { auditRedacted: audit.redacted, auditSealed: audit.sealed };
          // W3.15 (`BA-privacy-04`): the epoch that recorded the chain rewrite is
          // part of the erasure's own manifest, so the proof is resumable too.
          return { tombstones, ...auditCounts, auditEpochId: audit.epochId, auditEpochSequence: audit.epochSequence };
        },
        finalize: async () => {
          const contentDetail = mergeStepDetails(await journal.load(erasureId), 'content');
          const auditDetail = mergeStepDetails(await journal.load(erasureId), 'audit');
          const content = (contentDetail.counts ?? {}) as Record<string, number>;
          const audit = {
            auditRedacted: Number(auditDetail.auditRedacted ?? 0),
            auditSealed: Number(auditDetail.auditSealed ?? 0),
          };
          const counts = Object.keys(content).length > 0 ? content : report;
          const auditNumbers = Object.keys(auditCounts).length > 0 ? auditCounts : audit;
          const paused =
            pausedScheduleIds.length > 0
              ? [...pausedScheduleIds]
              : ((contentDetail.pausedScheduleIds ?? []) as string[]);
          const tombstones = (mergeStepDetails(await journal.load(erasureId), 'audit').tombstones ?? []) as string[];
          const result = await this.finalizeUser(
            erasure,
            tombstones,
            { ...counts, ...auditNumbers },
            scrubber,
            paused,
            now,
          );
          return {
            authzVersion: result.authzVersion,
            signedFilesQueued: result.signedFilesQueued,
            transfers: result.transfers,
          };
        },
        'principal-context': async () => {
          const detail = mergeStepDetails(await journal.load(erasureId), 'finalize');
          const authzVersion = Number(detail.authzVersion ?? 0);
          await this.notifyPrincipalContextChanged(erasure.userId, authzVersion);
          return { authzVersion };
        },
        ledger: async () => {
          const detail = mergeStepDetails(await journal.load(erasureId), 'audit');
          const tombstones = (detail.tombstones ?? []) as string[];
          const finalizeDetail = mergeStepDetails(await journal.load(erasureId), 'finalize');
          // W3.53 (`BA-privacy-10`): a failed append is a failed *phase*, not a log
          // line. The erasure stays PARTIAL and maintenance retries the append, so
          // the off-database record that a restore depends on cannot be missing
          // while the database says the erasure completed.
          const appended = await this.appendLedger(erasure, tombstones, now);
          // The purge is compensating, not part of the claim: a failure here only
          // logs, exactly as before — maintenance retries the deletion.
          const purged = await this.purgeQueuedTransferFiles(
            erasureId,
            Number(finalizeDetail.signedFilesQueued ?? 0),
          );
          return {
            appended,
            tombstones: tombstones.length,
            purged,
          };
        },
        reconcile: async () => {
          const leftovers = await this.reconcile(erasure);
          const remaining = Object.values(leftovers).filter((value) => value > 0);
          if (remaining.length > 0) {
            throw new Error(
              `reconcile_leftovers:${Object.entries(leftovers)
                .filter(([, value]) => value > 0)
                .map(([key, value]) => `${key}=${value}`)
                .join(',')}`,
            );
          }
          return leftovers;
        },
      },
    });

    if (saga.outcome.status === 'COMPLETED') {
      await this.finishCompleted(erasureId, report, saga.details);
      return this.getErasure(erasureId);
    }
    if (saga.error === 'already_anonymized') {
      // Another run got there first; there is nothing left to erase and nothing
      // owed, so this erasure is closed as completed rather than as a failure.
      return this.finish(erasureId, 'COMPLETED', { note: 'already_anonymized' });
    }
    if (saga.outcome.failedStep === 'guard' && saga.executed.length === 0) {
      this.logger.warn(`privacy_erasure_blocked erasure=${erasureId} reason=${saga.error ?? 'unknown'}`);
      return this.finish(erasureId, 'FAILED', null, saga.error);
    }
    this.logger.warn(
      `privacy_erasure_partial erasure=${erasureId} step=${saga.outcome.failedStep ?? 'unknown'} reason=${saga.error ?? 'unknown'}`,
    );
    return this.finishPartial(erasureId, saga.outcome, saga.error, saga.details, report);
  }

  /**
   * W3.13: the cheapest proof that the subject is really gone.
   *
   * `reconcile` does not repeat the inventory — it asks the tables that a completed
   * erasure must have emptied (sessions, personal notifications, roles, memberships,
   * and — when asked — the person's own attachments) plus the `User` row itself.
   * A non-zero counter turns the run into `PARTIAL` instead of the old habit of
   * reporting `COMPLETED` because no exception was thrown.
   */
  private async reconcile(erasure: ErasureRecord): Promise<Record<string, number>> {
    const userId = erasure.userId;
    const [sessions, notifications, roles, groups, attachments, user] = await Promise.all([
      this.prisma.userSession.count({ where: { userId } }),
      this.prisma.notification.count({ where: { userId } }),
      this.prisma.userRole.count({ where: { userId } }),
      this.prisma.groupMember.count({ where: { userId } }),
      erasure.deleteOwnAttachments
        ? this.prisma.ticketAttachment.count({ where: { uploadedByUserId: userId } })
        : Promise.resolve(0),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { anonymizedAt: true, isActive: true },
      }),
    ]);
    return {
      sessions,
      notifications,
      roles,
      groups,
      attachments,
      userNotAnonymized: user?.anonymizedAt === null || user === null ? 1 : 0,
      userStillActive: user?.isActive === true ? 1 : 0,
    };
  }

  private async finishCompleted(
    erasureId: string,
    report: Record<string, number>,
    details: Readonly<Record<string, Record<string, unknown>>>,
  ): Promise<void> {
    const content = (details.content?.counts ?? {}) as Record<string, number>;
    const stored = (await this.prisma.privacyErasure.findUniqueOrThrow({
      where: { id: erasureId },
      select: { report: true },
    })) as { report: unknown };
    const merged = this.mergeReport(stored.report, details, content, report);
    await this.prisma.privacyErasure.update({
      where: { id: erasureId },
      data: {
        status: 'COMPLETED',
        error: null,
        completedAt: new Date(),
        report: {
          ...merged,
          steps: erasureStepKeys.filter((key) => details[key] !== undefined),
        } as never,
      },
    });
  }

  /**
   * The report a terminal write stores.
   *
   * W3.13: `finalizeUser` already committed the numbers only *it* knows (asset
   * transfer snapshots, queued files, text replacements) inside its transaction.
   * The manifest closes the run afterwards, so it must merge what is stored —
   * not replace it with the content counts — otherwise a successful erasure
   * would report less than it did, and a resumed run (where `finalize` is skipped)
   * would report nothing at all.
   */
  private mergeReport(
    storedReport: unknown,
    details: Readonly<Record<string, Record<string, unknown>>>,
    content: Record<string, number>,
    report: Record<string, number>,
  ): Record<string, unknown> {
    const stored =
      typeof storedReport === 'object' && storedReport !== null && !Array.isArray(storedReport)
        ? (storedReport as Record<string, unknown>)
        : {};
    const finalize = details.finalize ?? {};
    const numbers = Object.keys(content).length > 0 ? content : report;
    const queued = details.content?.pausedScheduleIds;
    return {
      ...stored,
      ...numbers,
      assetTransfers: Number(finalize.transfers ?? stored.assetTransfers ?? 0),
      assetTransferFilesQueued: Number(finalize.signedFilesQueued ?? stored.assetTransferFilesQueued ?? 0),
      assetTransferTextReplacements: Number(
        stored.assetTransferTextReplacements ?? 0,
      ),
      auditRedacted: Number(details.audit?.auditRedacted ?? 0),
      auditSealed: Number(details.audit?.auditSealed ?? 0),
      pausedScheduleIds: (Array.isArray(queued) ? queued : (stored.pausedScheduleIds ?? [])) as string[],
    };
  }

  /**
   * `PARTIAL`: something was erased, the run stopped at a named phase. The report
   * keeps the counts of the closed phases and states which phase is owed, so the
   * operator is not told "FAILED" about a subject whose sessions are already gone.
   */
  private async finishPartial(
    erasureId: string,
    outcome: ErasureOutcome,
    error: string | null,
    details: Readonly<Record<string, Record<string, unknown>>>,
    report: Record<string, number>,
  ): Promise<ErasureView> {
    const content = (details.content?.counts ?? {}) as Record<string, number>;
    const stored = (await this.prisma.privacyErasure.findUniqueOrThrow({
      where: { id: erasureId },
      select: { report: true },
    })) as { report: unknown };
    const merged = this.mergeReport(stored.report, details, content, report);
    await this.prisma.privacyErasure.update({
      where: { id: erasureId },
      data: {
        status: 'PARTIAL',
        error: `${outcome.failedStep ?? 'unknown'}: ${error ?? 'unknown'}`.slice(0, 1000),
        report: {
          ...merged,
          stepsCompleted: outcome.status === 'PARTIAL' ? outcome.completed : [],
          stepsOwed: outcome.status === 'PARTIAL' ? outcome.failedStep : null,
        } as never,
      },
    });
    return this.getErasure(erasureId);
  }

  private async finalizeUser(
    erasure: ErasureRecord,
    tombstones: string[],
    report: Record<string, number>,
    scrubber: TextScrubber,
    pausedScheduleIds: readonly string[],
    now: Date,
  ): Promise<AssetTransferAnonymizationResult & { readonly authzVersion: number }> {
    const tag = erasure.pseudonym.slice(erasure.pseudonym.lastIndexOf('#') + 1);
    for (let attempt = 0; ; attempt += 1) {
      const pseudonym = createPseudonym(attempt);
      try {
        const assetTransferScrub = await this.prisma.$transaction(async (transaction) => {
          await lockActiveSuperAdminInvariant(transaction);
          if (await hasSuperAdminRole(transaction, erasure.userId)) {
            throw new Error(`blocked:${anonymizationBlockReasons.superAdmin}`);
          }
          const deletedRoles = await transaction.userRole.deleteMany({
            where: { userId: erasure.userId },
          });
          const deletedGroups = await transaction.groupMember.deleteMany({
            where: { userId: erasure.userId },
          });
          if (deletedRoles.count > 0) report.roles = deletedRoles.count;
          if (deletedGroups.count > 0) report.groups = deletedGroups.count;
          const finalizedUser = await transaction.user.update({
            where: { id: erasure.userId },
            data: {
              email: pseudonym.email,
              displayName: erasure.pseudonym,
              isActive: false,
              anonymizedAt: now,
              localPasswordHash: null,
              mustChangePassword: false,
              passwordChangedAt: null,
              preferredLocale: null,
              keyboardShortcuts: null,
              entraObjectId: null,
              directoryObjectGuid: null,
              distinguishedName: null,
              company: null,
              department: null,
              managerUserId: null,
              directorySyncedAt: null,
              authzVersion: { increment: 1 },
            },
            select: { authzVersion: true },
          });
          // Nobody reports to an anonymized person any more.
          await transaction.user.updateMany({ where: { managerUserId: erasure.userId }, data: { managerUserId: null } });
          // Frozen transfer records print the pseudonym; free text uses the same identifier scrubber.
          let transferTextReplacements = 0;
          const assetTransfers = await scrubAssetTransferSnapshots(
            transaction,
            erasure.userId,
            erasure.pseudonym,
            (value) => {
              const scrubbed = scrubber.scrub(value);
              transferTextReplacements += scrubbed.count;
              return scrubbed.text;
            },
          );
          await transaction.assetSignatory.deleteMany({ where: { userId: erasure.userId } });
          /*
            W3.13 (`BA-privacy-02`): the commit records *what it changed*, not the
            final verdict. `COMPLETED` is written by the manifest once every phase —
            including `reconcile` — has closed, so a process that dies after this
            transaction cannot leave a row claiming completeness it never proved.
          */
          await transaction.privacyErasure.update({
            where: { id: erasure.id },
            data: {
              tombstones,
              report: {
                ...report,
                assetTransfers: assetTransfers.transfers,
                assetTransferTextReplacements: transferTextReplacements,
                assetTransferFilesQueued: assetTransfers.signedFilesQueued,
                pausedScheduleIds: [...pausedScheduleIds],
              },
              error: null,
            },
          });
          await recordAuditEntry(transaction as never, {
            action: auditLogActions.privacySubjectAnonymized,
            entityType: auditLogEntityTypes.user,
            entityId: erasure.userId,
            metadata: { erasureId: erasure.id, pseudonymTag: tag, report },
            actorUserId: erasure.requestedByUserId,
          });
          return {
            ...assetTransfers,
            textReplacements: transferTextReplacements,
            authzVersion: finalizedUser.authzVersion,
          };
        });
        return assetTransferScrub;
      } catch (error) {
        // A random e-mail collision is practically impossible; retry twice anyway.
        if (attempt >= 2 || !isUniqueViolation(error)) throw error;
      }
    }
  }

  private async notifyPrincipalContextChanged(
    userId: string,
    authzVersion: number,
  ): Promise<void> {
    const invalidator = this.principalContextInvalidator;
    if (invalidator === undefined) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        invalidator.notifyUserChanged(userId, authzVersion),
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            timedOut = true;
            resolve();
          }, principalInvalidationTimeoutMs);
        }),
      ]);
      if (timedOut) {
        this.logger.warn(
          `privacy_authz_invalidation_timeout user=${userId} timeout_ms=${principalInvalidationTimeoutMs}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `privacy_authz_invalidation_failed user=${userId} reason=${errorText(error)}`,
      );
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  /**
   * W3.53 (`BA-privacy-10`): the append is part of the erasure, not a courtesy.
   * A failure is logged **and rethrown**, so the phase is recorded as failed, the
   * erasure becomes `PARTIAL` and `maintain()` retries it (the attempt cap still
   * bounds a ledger that stays broken). The append itself is idempotent, so the
   * retry after a duplicate delivery adds nothing.
   */
  private async appendLedger(erasure: ErasureRecord, tombstones: string[], now: Date): Promise<boolean> {
    if (this.ledger === undefined) return false;
    try {
      const result = await this.ledger.append({
        v: 1,
        erasureId: erasure.id,
        userId: erasure.userId,
        pseudonym: erasure.pseudonym,
        tombstones,
        deleteOwnAttachments: erasure.deleteOwnAttachments,
        requestedByUserId: erasure.requestedByUserId,
        completedAt: now.toISOString(),
      });
      if (!result.appended && result.reason === 'duplicate') {
        this.logger.log(`privacy_ledger_already_present erasure=${erasure.id} seq=${result.seq ?? '?'}`);
      }
      return true;
    } catch (error) {
      const detail = error instanceof ErasureLedgerBrokenError || error instanceof ErasureLedgerLockedError
        ? ` code=${error.name}`
        : '';
      this.logger.error(
        `privacy_ledger_append_failed erasure=${erasure.id}${detail} reason=${errorText(error)} retry=maintenance`,
      );
      throw error;
    }
  }

  /**
   * W3.13: kept from the pre-saga flow, moved into the `ledger` phase so the
   * manifest still records it. Queued transfer files whose records were scrubbed
   * are removed best-effort; a committed marker already makes them unavailable,
   * so a failure here never changes the erasure outcome.
   */
  private async purgeQueuedTransferFiles(erasureId: string, signedFilesQueued: number): Promise<number> {
    if (signedFilesQueued <= 0) return 0;
    try {
      const purge = await purgePendingAssetTransferFiles(this.prisma, this.attachmentStorage, {
        limit: 100,
      });
      if (purge.failures > 0 || purge.remaining > 0) {
        this.logger.warn(
          `privacy_erasure_transfer_purge_pending erasure=${erasureId} purged=${purge.purged} remaining=${purge.remaining} failures=${purge.failures}`,
        );
      }
      return purge.purged;
    } catch (error) {
      this.logger.warn(
        `privacy_erasure_transfer_purge_failed erasure=${erasureId} reason=${errorText(error)}`,
      );
      return 0;
    }
  }

  private async finish(
    erasureId: string,
    status: 'COMPLETED' | 'FAILED',
    report: Record<string, unknown> | null,
    error: string | null = null,
  ): Promise<ErasureView> {
    await this.prisma.privacyErasure.update({
      where: { id: erasureId },
      data: {
        status,
        error: error?.slice(0, 1000) ?? null,
        ...(report === null ? {} : { report: report as never }),
        ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}),
      },
    });
    return this.getErasure(erasureId);
  }

  private async loadSubject(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        displayName: true,
        email: true,
        distinguishedName: true,
        directoryObjectGuid: true,
        entraObjectId: true,
      },
    });
    if (user === null) throw new PrivacyError(privacyErrorCodes.notFound);
    const manual = await this.prisma.manualDirectoryUser.findMany({
      where: { email: { equals: user.email, mode: 'insensitive' } },
      select: { login: true },
    });
    const identifiers = {
      displayName: user.displayName,
      email: user.email,
      distinguishedName: user.distinguishedName,
      logins: manual.map((row) => row.login),
    };
    return {
      ...user,
      scrubberFor: (replacement: string): TextScrubber => createTextScrubber(identifiers, replacement),
    };
  }
}

/** Placeholder shown in preview examples (the real tag is allocated on request). */
export const previewReplacement = 'Bivši korisnik #····';

export function toErasureView(
  row: ErasureRecord,
  steps: readonly {
    readonly stepKey: string;
    readonly status: string;
    readonly attempts: number;
    readonly error: string | null;
    readonly startedAt: Date;
    readonly finishedAt: Date | null;
    readonly detail: unknown;
  }[] | null = null,
): ErasureView {
  return {
    id: row.id,
    userId: row.userId,
    pseudonym: row.pseudonym,
    status: row.status as ErasureStatus,
    deleteOwnAttachments: row.deleteOwnAttachments,
    requestId: row.requestId,
    preview: (row.preview as AnonymizationPreview | null) ?? null,
    report: (row.report as Record<string, unknown> | null) ?? null,
    error: row.error,
    requestedByUserId: row.requestedByUserId,
    approvedByUserId: row.approvedByUserId,
    approvalDeadline: row.approvalDeadline?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    steps:
      steps === null
        ? null
        : steps.map((step) => ({
            stepKey: step.stepKey,
            status: step.status,
            attempts: step.attempts,
            error: step.error,
            startedAt: step.startedAt.toISOString(),
            finishedAt: step.finishedAt?.toISOString() ?? null,
            detail:
              typeof step.detail === 'object' && step.detail !== null && !Array.isArray(step.detail)
                ? (step.detail as Record<string, unknown>)
                : null,
          })),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
