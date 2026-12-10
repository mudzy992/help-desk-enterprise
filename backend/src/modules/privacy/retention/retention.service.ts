import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { redisTokens } from '../../../common/redis/redis.tokens';
import { auditLogActions, auditLogEntityTypes } from '../../audit-log/audit-log.constants';
import { recordAuditEntry } from '../../audit-log/record-audit-entry';
import { TICKET_ATTACHMENT_STORAGE } from '../../tickets/attachments/attachment-storage.token';
import type { TicketAttachmentStorage } from '../../tickets/attachments/attachments.types';
import { PrivacyConfigurationLoader, type PrivacyConfiguration } from '../privacy-configuration.loader';
import {
  privacyErrorCodes,
  privacyLimits,
  retentionCategories,
  retentionCategoriesRequiringDryRun,
  type RetentionCategory,
} from '../privacy.constants';
import { PrivacyError } from '../privacy.error';
import {
  clampPrivacyLimit,
  decodePrivacyCursor,
  privacyCursorWhere,
  toPrivacyPage,
  type PrivacyPage,
  type PrivacyPageQuery,
} from '../listing/privacy-page';
import { createRetentionExecutors, type RetentionExecutor } from './retention-executors';
import { purgePendingAssetTransferFiles } from '../../assets/transfers/purge-asset-transfer-files';
import {
  evaluateExecutionGate,
  nightlyRunKey,
  retentionCutoff,
  retentionExecutionOrder,
  RetentionRefCollector,
  type ExecutionGate,
} from './retention-plan';
import { RetentionLease, RetentionLeaseLostError } from './retention-lease';

export type RetentionMode = 'DRY_RUN' | 'EXECUTE';

/**
 * W3.52 (`BA-privacy-09`): the `QUEUED` row this job carried was already claimed
 * or cancelled, so the job has nothing left to do.
 */
export class QueuedRunNotClaimable extends Error {
  constructor(readonly view: RetentionRunView) {
    super('retention run is not queued any more');
    this.name = QueuedRunNotClaimable.name;
  }
}

export type RetentionRunView = {
  readonly id: string;
  readonly category: RetentionCategory;
  readonly mode: RetentionMode;
  readonly status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'SKIPPED';
  readonly configDays: number | null;
  readonly itemCount: number;
  readonly bytesFreed: number;
  readonly oldestAt: string | null;
  readonly newestAt: string | null;
  readonly refsCount: number;
  readonly refsTruncated: boolean;
  readonly error: string | null;
  readonly triggeredByUserId: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
};

export type RetentionCategoryView = {
  readonly category: RetentionCategory;
  readonly days: number;
  readonly enabled: boolean;
  readonly requiresDryRun: boolean;
  readonly gate: ExecutionGate;
  readonly lastDryRun: RetentionRunView | null;
  readonly lastExecution: RetentionRunView | null;
};

export type RetentionOverview = {
  readonly runAtLocalTime: string;
  readonly timeZone: string;
  readonly maxMinutesPerNight: number;
  readonly categories: readonly RetentionCategoryView[];
};

const runSelect = {
  id: true,
  category: true,
  mode: true,
  status: true,
  configDays: true,
  itemCount: true,
  bytesFreed: true,
  oldestAt: true,
  newestAt: true,
  refs: true,
  refsTruncated: true,
  error: true,
  triggeredByUserId: true,
  startedAt: true,
  finishedAt: true,
} as const;

type RunRecord = {
  readonly id: string;
  readonly category: string;
  readonly mode: string;
  readonly status: string;
  readonly configDays: number | null;
  readonly itemCount: number;
  readonly bytesFreed: bigint;
  readonly oldestAt: Date | null;
  readonly newestAt: Date | null;
  readonly refs: string[];
  readonly refsTruncated: boolean;
  readonly error: string | null;
  readonly triggeredByUserId: string | null;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
};

const nightKeyPrefix = 'privacy:retention:night:';
const nightKeyTtlSeconds = 36 * 60 * 60;

/**
 * Paket 2.6 (§7): retention policies. Runs in the worker only (nightly, or a
 * dry run / manual run requested from the UI). Every run is a `RetentionRun`
 * row (counts, date range, ticket numbers — no content) and an audit entry.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);
  private readonly executors: Readonly<Record<RetentionCategory, RetentionExecutor>>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configurationLoader: PrivacyConfigurationLoader,
    @Inject(TICKET_ATTACHMENT_STORAGE) private readonly storage: TicketAttachmentStorage,
    @Inject(redisTokens.client) private readonly redis: Redis,
  ) {
    this.executors = createRetentionExecutors(prisma, storage);
  }

  /**
   * Purge markers can be created by anonymization while transfer retention is
   * disabled. Retry them on the regular maintenance cadence independently of
   * the DPO-configured retention period.
   */
  async retryPendingAssetTransferFilePurges() {
    return purgePendingAssetTransferFiles(this.prisma, this.storage, { limit: 100 });
  }

  /** Called every 15 minutes; runs once per local night inside the window. */
  async sweepNightly(now: Date = new Date()): Promise<readonly RetentionRunView[]> {
    const configuration = await this.configurationLoader.load();
    if (!configuration.enabled) return [];
    const nightKey = nightlyRunKey(now, configuration.timeZone, configuration.runAtLocalTime);
    if (nightKey === null) return [];
    // One run per night across all workers (and after restarts).
    const claimed = await this.redis.set(`${nightKeyPrefix}${nightKey}`, '1', 'EX', nightKeyTtlSeconds, 'NX');
    if (claimed !== 'OK') return [];
    // The budget is real elapsed time, not `now` plus N minutes: `now` is injected
    // (tests, and a caller that asks about a specific night), while the loop below
    // compares against the wall clock. Deriving the deadline from the injected
    // instant mixed the two clocks — a sweep asked about a night that has already
    // passed returned `[]` immediately, as if it had spent its budget (W2.57b).
    const deadline = new Date(Date.now() + configuration.maxMinutesPerNight * 60_000);
    const results: RetentionRunView[] = [];
    for (const category of retentionExecutionOrder) {
      // A missing or non-numeric period is off, never "run with no limit".
      const days = configuration.retentionDays[category] ?? 0;
      if (!Number.isFinite(days) || days <= 0) continue;
      if (Date.now() >= deadline.getTime()) break;
      try {
        results.push(
          await this.runCategory({ category, mode: 'EXECUTE', triggeredByUserId: null, deadline, configuration, now }),
        );
      } catch (error) {
        this.logger.warn(`privacy_retention_failed category=${category} reason=${errorText(error)}`);
      }
    }
    await this.prisma.retentionRun
      .deleteMany({
        where: { startedAt: { lt: new Date(now.getTime() - privacyLimits.runRetentionDays * 86_400_000) } },
      })
      .catch(() => null);
    return results;
  }

  /**
   * Runs one category. DRY_RUN only counts; EXECUTE is gated (§7.3) and runs
   * in batches until nothing is left or the deadline passes (PARTIAL — the
   * next night continues).
   */
  async runCategory(input: {
    readonly category: RetentionCategory;
    readonly mode: RetentionMode;
    readonly triggeredByUserId: string | null;
    readonly deadline: Date;
    readonly configuration?: PrivacyConfiguration;
    readonly now?: Date;
    /**
     * W3.52 (`BA-privacy-09`): the `QUEUED` row the request already committed.
     * When present this call runs **that** row instead of creating a new one, so
     * the operator's pending request and the run that fulfils it are one record.
     */
    readonly runId?: string;
  }): Promise<RetentionRunView> {
    const configuration = input.configuration ?? (await this.configurationLoader.load());
    const now = input.now ?? new Date();
    // A partial configuration (an older installation, a hand-written object)
    // must never authorise deletion: a missing or non-numeric period is off.
    const days = configuration.retentionDays[input.category] ?? 0;
    if (!Number.isFinite(days) || days <= 0) {
      throw new PrivacyError(privacyErrorCodes.retentionDisabled, { category: input.category });
    }
    /*
      W3.14 (`BA-privacy-03`): one *lease* per category, not a bare flag.

      The old lock was `SET key 1 PX staleJobMs NX` and `DEL` in `finally`. Its TTL
      (30 min) was shorter than the run budget (240 min), so a long run kept
      deleting after it had lost the lock; and because the value carried no owner,
      its `finally` could delete the lock a *newer* worker had just taken. The
      lease carries a token, is renewed between batches, and can only be extended
      or deleted by the worker that took it.
    */
    const lease = await RetentionLease.acquire(this.redis, input.category, { now: now.getTime() });
    if (lease === null) throw new PrivacyError(privacyErrorCodes.alreadyRunning, { category: input.category });
    try {
      // Holding the lease means no other worker can be running this category, so
      // every `RUNNING` row it left behind belongs to a dead worker.
      await this.failAbandonedRuns(input.category, now);
      return await this.runLocked(input, days, now, lease);
    } catch (error) {
      // W3.52: this delivery lost the race for its own `QUEUED` row. That is a
      // no-op, not a failure: report the run as it stands and let the queue retire.
      if (error instanceof QueuedRunNotClaimable) return error.view;
      throw error;
    } finally {
      if (!(await lease.release().catch(() => false))) {
        // Not an error: the lease expired and somebody else owns the category now.
        this.logger.warn(`privacy_retention_lease_not_released category=${input.category}`);
      }
    }
  }

  private async runLocked(
    input: {
      readonly category: RetentionCategory;
      readonly mode: RetentionMode;
      readonly triggeredByUserId: string | null;
      readonly deadline: Date;
      readonly runId?: string;
    },
    days: number,
    now: Date,
    lease: RetentionLease,
  ): Promise<RetentionRunView> {

    if (input.mode === 'EXECUTE') {
      const gate = evaluateExecutionGate({
        category: input.category,
        configDays: days,
        now,
        history: await this.history(input.category),
      });
      if (!gate.allowed) {
        const skipped =
          input.runId === undefined
            ? ((await this.prisma.retentionRun.create({
                data: {
                  category: input.category,
                  mode: 'EXECUTE',
                  status: 'SKIPPED',
                  configDays: days,
                  error: gate.reason,
                  triggeredByUserId: input.triggeredByUserId,
                  startedAt: now,
                  finishedAt: now,
                  leaseToken: lease.token,
                },
                select: runSelect,
              })) as RunRecord)
            : await this.finishQueued(input.runId, lease, {
                status: 'SKIPPED',
                configDays: days,
                error: gate.reason,
                triggeredByUserId: input.triggeredByUserId,
                startedAt: now,
                finishedAt: now,
              });
        return toView(skipped);
      }
    }

    const cutoff = retentionCutoff(now, days);
    // W3.52: a manual request already committed its own `QUEUED` row; claiming it
    // is what turns "operator asked" into "worker is doing it", and a second
    // delivery of the same intent claims nothing and does not run twice.
    const run =
      input.runId === undefined
        ? await this.prisma.retentionRun.create({
            data: {
              category: input.category,
              mode: input.mode,
              status: 'RUNNING',
              configDays: days,
              triggeredByUserId: input.triggeredByUserId,
              startedAt: now,
              // The fencing token: only the lease holder may write this run's outcome.
              leaseToken: lease.token,
            },
            select: { id: true },
          })
        : await this.claimQueued(input.runId, input, days, now, lease);
    const executor = this.executors[input.category];
    let finished: RunRecord;
    try {
      if (input.mode === 'DRY_RUN') {
        await lease.keepAlive();
        const preview = await executor.preview(cutoff);
        finished = await this.writeRun(run.id, lease, {
          status: 'COMPLETED',
          itemCount: preview.count,
          bytesFreed: preview.bytes,
          oldestAt: preview.oldestAt,
          newestAt: preview.newestAt,
          finishedAt: new Date(),
        });
      } else {
        finished = await this.execute(run.id, executor, cutoff, input.deadline, lease);
      }
    } catch (error) {
      if (error instanceof RetentionLeaseLostError) {
        /*
          The lease is gone, so the outcome of this run is not ours to write: a
          newer worker may already be finalizing the same category. Writing
          `FAILED` here would overwrite its run, which is exactly the "stale owner
          touches somebody else's work" failure this finding is about.
        */
        finished = await this.currentRun(run.id);
      } else {
        finished = await this.writeRun(run.id, lease, {
          status: 'FAILED',
          error: errorText(error).slice(0, 1000),
          finishedAt: new Date(),
        });
      }
    }
    await recordAuditEntry(this.prisma, {
      action: auditLogActions.privacyRetentionRun,
      entityType: auditLogEntityTypes.retentionRun,
      entityId: finished.id,
      metadata: {
        category: finished.category,
        mode: finished.mode,
        status: finished.status,
        configDays: days,
        items: finished.itemCount,
        bytes: finished.bytesFreed.toString(),
      },
      actorUserId: input.triggeredByUserId,
    }).catch((error: unknown) => this.logger.warn(`privacy_retention_audit_failed reason=${errorText(error)}`));
    return toView(finished);
  }

  async overview(now: Date = new Date()): Promise<RetentionOverview> {
    const configuration = await this.configurationLoader.load();
    const categories = await Promise.all(
      retentionCategories.map(async (category): Promise<RetentionCategoryView> => {
        const days = configuration.retentionDays[category] ?? 0;
        const [lastDryRun, lastExecution, history] = await Promise.all([
          this.prisma.retentionRun.findFirst({
            where: { category, mode: 'DRY_RUN' },
            orderBy: { startedAt: 'desc' },
            select: runSelect,
          }),
          this.prisma.retentionRun.findFirst({
            where: { category, mode: 'EXECUTE' },
            orderBy: { startedAt: 'desc' },
            select: runSelect,
          }),
          this.history(category),
        ]);
        return {
          category,
          days,
          enabled: days > 0,
          requiresDryRun: retentionCategoriesRequiringDryRun.includes(category),
          gate: evaluateExecutionGate({ category, configDays: days, now, history }),
          lastDryRun: lastDryRun === null ? null : toView(lastDryRun as RunRecord),
          lastExecution: lastExecution === null ? null : toView(lastExecution as RunRecord),
        };
      }),
    );
    return {
      runAtLocalTime: configuration.runAtLocalTime,
      timeZone: configuration.timeZone,
      maxMinutesPerNight: configuration.maxMinutesPerNight,
      categories,
    };
  }

  /**
   * W3.54 (`BA-privacy-11`): `startedAt desc, id desc` pages instead of the first
   * fifty runs, plus the total for the filter and the number still unfinished —
   * a stuck run is exactly what an operator scrolls here to find.
   */
  async listRuns(
    filter: { readonly category?: RetentionCategory } & PrivacyPageQuery = {},
  ): Promise<PrivacyPage<RetentionRunView>> {
    const limit = clampPrivacyLimit(filter.limit);
    const cursor = decodePrivacyCursor(filter.cursor);
    const baseWhere = filter.category === undefined ? {} : { category: filter.category };
    const [rows, total, backlog] = await Promise.all([
      this.prisma.retentionRun.findMany({
        where: { AND: [baseWhere, privacyCursorWhere('startedAt', cursor, 'desc')] },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: runSelect,
      }) as Promise<RunRecord[]>,
      this.prisma.retentionRun.count({ where: baseWhere }),
      this.prisma.retentionRun.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } }),
    ]);
    const result = toPrivacyPage({
      rows,
      limit,
      total,
      backlog,
      cursorOf: (row) => ({ k: row.startedAt.toISOString(), id: row.id }),
    });
    return { ...result, items: result.items.map(toView) };
  }

  /** CSV of ticket numbers (or request ids) touched by a run — no content. */
  async runRefsCsv(id: string): Promise<{ readonly filename: string; readonly body: string }> {
    const run = (await this.prisma.retentionRun.findUnique({ where: { id }, select: runSelect })) as RunRecord | null;
    if (run === null) throw new PrivacyError(privacyErrorCodes.notFound);
    const lines = ['ref', ...run.refs.map((ref) => (/^[A-Za-z0-9_-]+$/.test(ref) ? ref : `"${ref.replace(/"/g, '""')}"`))];
    if (run.refsTruncated) lines.push('# truncated');
    return {
      filename: `retention-${run.category}-${run.startedAt.toISOString().slice(0, 10)}-${run.id}.csv`,
      body: `${lines.join('\n')}\n`,
    };
  }

  private async execute(
    runId: string,
    executor: RetentionExecutor,
    cutoff: Date,
    deadline: Date,
    lease: RetentionLease,
  ): Promise<RunRecord> {
    const refs = new RetentionRefCollector();
    let items = 0;
    let bytes = 0n;
    let failures = 0;
    let oldestAt: Date | null = null;
    let newestAt: Date | null = null;
    let done = false;
    while (!done && Date.now() < deadline.getTime()) {
      /*
        W3.14: the lease is checked *before* every batch, so a worker that lost it
        never deletes anything else. The previous code only had a TTL to rely on,
        and the run budget was longer than that TTL.
      */
      await lease.keepAlive();
      const batch = await executor.executeBatch(cutoff);
      items += batch.items;
      bytes += batch.bytes;
      failures += batch.failures;
      refs.add(batch.refs);
      if (batch.oldestAt !== null && (oldestAt === null || batch.oldestAt < oldestAt)) oldestAt = batch.oldestAt;
      if (batch.newestAt !== null && (newestAt === null || batch.newestAt > newestAt)) newestAt = batch.newestAt;
      done = batch.done;
    }
    const collected = refs.result();
    return this.writeRun(runId, lease, {
      status: done && failures === 0 ? 'COMPLETED' : 'PARTIAL',
      itemCount: items,
      bytesFreed: bytes,
      oldestAt,
      newestAt,
      refs: collected.refs,
      refsTruncated: collected.truncated,
      error: failures > 0 ? `failures=${failures}` : done ? null : 'time_budget_exhausted',
      finishedAt: new Date(),
    });
  }

  /**
   * W3.14 (`BA-privacy-03`): every write of a run's outcome is fenced on the
   * lease token. `updateMany` with `{ id, leaseToken }` either writes the row or
   * matches nothing — a stale owner whose lease expired (and whose category may
   * already belong to a newer worker) cannot overwrite the newer run.
   */
  private async writeRun(
    runId: string,
    lease: RetentionLease,
    data: Parameters<PrismaService['retentionRun']['updateMany']>[0]['data'],
  ): Promise<RunRecord> {
    const written = await this.prisma.retentionRun.updateMany({
      where: { id: runId, leaseToken: lease.token },
      data,
    });
    if (written.count === 0) {
      this.logger.warn(`privacy_retention_run_fenced category=${lease.category} run=${runId}`);
      throw new RetentionLeaseLostError(lease.category);
    }
    return this.currentRun(runId);
  }

  /**
   * W3.52: `QUEUED` → `RUNNING` for the row the request created. `null`-safe: if
   * the row is no longer queued (cancelled, or another delivery claimed it first)
   * the caller gets that run's current state instead of a second execution.
   */
  private async claimQueued(
    runId: string,
    input: { readonly category: RetentionCategory; readonly mode: RetentionMode; readonly triggeredByUserId: string | null },
    days: number,
    now: Date,
    lease: RetentionLease,
  ): Promise<{ id: string }> {
    const claimed = await this.prisma.retentionRun.updateMany({
      where: { id: runId, status: 'QUEUED', category: input.category, mode: input.mode },
      data: {
        status: 'RUNNING',
        configDays: days,
        triggeredByUserId: input.triggeredByUserId,
        startedAt: now,
        leaseToken: lease.token,
      },
    });
    if (claimed.count === 0) {
      // Not ours to run: either it already ran or it was cancelled. Returning its
      // state keeps the delivery idempotent rather than inventing a second run.
      const existing = await this.currentRun(runId);
      throw new QueuedRunNotClaimable(toView(existing));
    }
    return { id: runId };
  }

  /** W3.52: a queued run the gate refuses (no fresh dry run) still becomes a row. */
  private async finishQueued(
    runId: string,
    lease: RetentionLease,
    data: {
      readonly status: 'SKIPPED';
      readonly configDays: number;
      readonly error: string;
      readonly triggeredByUserId: string | null;
      readonly startedAt: Date;
      readonly finishedAt: Date;
    },
  ): Promise<RunRecord> {
    await this.prisma.retentionRun.updateMany({
      where: { id: runId, status: 'QUEUED' },
      data: { ...data, leaseToken: lease.token },
    });
    return this.currentRun(runId);
  }

  /** W3.52: the category of a run a queued job points at (null when it is gone). */
  async pendingCategory(runId: string): Promise<RetentionCategory | null> {
    const row = await this.prisma.retentionRun.findUnique({
      where: { id: runId },
      select: { category: true },
    });
    if (row === null) return null;
    return (retentionCategories as readonly string[]).includes(row.category)
      ? (row.category as RetentionCategory)
      : null;
  }

  /**
   * W3.52: a request whose intent was never delivered (a dead-lettered outbox row)
   * must not sit in `QUEUED` forever. After an hour the row is failed with a
   * reason an operator can act on; the outbox keeps its own error.
   */
  async failStaleQueued(now: Date = new Date(), olderThanMs: number = 60 * 60 * 1000): Promise<number> {
    const result = await this.prisma.retentionRun.updateMany({
      where: { status: 'QUEUED', startedAt: { lt: new Date(now.getTime() - olderThanMs) } },
      data: { status: 'FAILED', error: 'intent_not_delivered', finishedAt: now },
    });
    return result.count;
  }

  private async currentRun(runId: string): Promise<RunRecord> {
    const row = (await this.prisma.retentionRun.findUnique({
      where: { id: runId },
      select: runSelect,
    })) as RunRecord | null;
    if (row === null) throw new PrivacyError(privacyErrorCodes.notFound);
    return row;
  }

  private async history(category: RetentionCategory) {
    return this.prisma.retentionRun.findMany({
      where: { category, status: { in: ['COMPLETED', 'PARTIAL'] } },
      orderBy: { startedAt: 'desc' },
      take: privacyLimits.runsListed,
      select: { category: true, mode: true, status: true, configDays: true, startedAt: true },
    });
  }

  /**
   * W3.14: called only while this worker holds the category lease, which means no
   * other worker can be executing that category — so a leftover `RUNNING` row is
   * abandoned by definition, whatever its age. The old code compared `startedAt`
   * against `staleJobMs`, so a row left by a worker that died five minutes ago
   * stayed `RUNNING` for another 25 minutes while the lease (correctly) allowed a
   * new run to start.
   */
  private async failAbandonedRuns(category: RetentionCategory, now: Date): Promise<void> {
    await this.prisma.retentionRun.updateMany({
      where: { category, status: 'RUNNING' },
      data: { status: 'FAILED', error: 'stale', finishedAt: now },
    });
  }
}

function toView(row: RunRecord): RetentionRunView {
  return {
    id: row.id,
    category: row.category as RetentionCategory,
    mode: row.mode as RetentionMode,
    status: row.status as RetentionRunView['status'],
    configDays: row.configDays,
    itemCount: row.itemCount,
    bytesFreed: Number(row.bytesFreed),
    oldestAt: row.oldestAt?.toISOString() ?? null,
    newestAt: row.newestAt?.toISOString() ?? null,
    refsCount: row.refs.length,
    refsTruncated: row.refsTruncated,
    error: row.error,
    triggeredByUserId: row.triggeredByUserId,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
