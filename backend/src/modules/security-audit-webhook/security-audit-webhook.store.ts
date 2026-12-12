import { Injectable } from '@nestjs/common';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  auditWebhookEpochCursor,
  isAuditWebhookAction,
  type AuditWebhookCursor,
  type AuditWebhookRow,
} from './security-audit-webhook.batch';
import { securityAuditWebhookActionPrefixes, securityAuditWebhookStateId } from './security-audit-webhook.constants';
import { auditWebhookLeaseUntil, type AuditWebhookStateDelta } from './security-audit-webhook.lease';
import type { AuditWebhookOpenTransactions } from './security-audit-webhook.settle';
import type {
  AuditWebhookKeyRotationInput,
  AuditWebhookQuarantineCounts,
  AuditWebhookQuarantineInput,
  AuditWebhookQuarantineRange,
  AuditWebhookState,
  AuditWebhookStore,
} from './security-audit-webhook.delivery';

const stateId = securityAuditWebhookStateId;

/** Prisma side of the export: the audit rows in (createdAt, id) order and one state row. */
@Injectable()
export class SecurityAuditWebhookPrismaStore implements AuditWebhookStore {
  constructor(private readonly prisma: PrismaService) {}

  async loadState(): Promise<AuditWebhookState> {
    const row = await this.prisma.securityAuditWebhookState.upsert({
      where: { id: stateId },
      create: { id: stateId },
      update: {},
    });
    return {
      cursor:
        row.cursorCreatedAt === null || row.cursorId === null
          ? null
          : { createdAt: row.cursorCreatedAt, id: row.cursorId },
      pendingSince: row.pendingSince,
      sentTotal: row.sentTotal,
      failedTotal: row.failedTotal,
      droppedTotal: row.droppedTotal,
      lastSuccessAt: row.lastSuccessAt,
      lastErrorCode: row.lastErrorCode,
      quarantinedTotal: row.quarantinedTotal,
      replayedTotal: row.replayedTotal,
      expiredTotal: row.expiredTotal,
      lockOwner: row.lockOwner,
      lockUntil: row.lockUntil,
      activeKeyId: row.activeKeyId,
      keyRotatedAt: row.keyRotatedAt,
      keyRotationsTotal: row.keyRotationsTotal,
      lastTickAt: row.lastTickAt,
      lastTickOutcome: row.lastTickOutcome,
      lastAttemptedAt: row.lastAttemptedAt,
      lastAttemptedCreatedAt: row.lastAttemptedCreatedAt,
      lastAttemptedId: row.lastAttemptedId,
      rangeDigest: row.rangeDigest,
      rangeDigestEvents: row.rangeDigestEvents,
      destinationFingerprint: row.destinationFingerprint,
    };
  }

  /**
   * W3.43 (`BA-security-audit-webhook-05`): takes the state row, or reports who
   * has it. **One** conditional UPDATE - the check and the claim are the same
   * statement, so there is no read-then-write window two ticks could both win.
   * `isAuditWebhookLeaseFree` describes the same rule and is what the unit tests
   * pin.
   */
  async acquireLease(owner: string, now: Date, ttlMilliseconds: number): Promise<boolean> {
    const until = auditWebhookLeaseUntil(now, ttlMilliseconds);
    const result = await this.prisma.securityAuditWebhookState.updateMany({
      where: {
        id: stateId,
        OR: [{ lockOwner: null }, { lockUntil: null }, { lockUntil: { lte: now } }],
      },
      data: { lockOwner: owner, lockUntil: until },
    });
    return result.count === 1;
  }

  /**
   * Commits what a tick changed. The `lockOwner` condition is the invariant: a
   * tick whose lease expired while it was stalled matches nothing and gets
   * `false`, so its stale counters and cursor never reach the row.
   */
  async commitState(owner: string, delta: AuditWebhookStateDelta): Promise<boolean> {
    // W3.86: `increment` runs on the database, so nothing here reads a counter,
    // adds one and writes it back - the ceiling was never the only risk.
    const counters: Record<string, { increment: bigint }> = {};
    if (delta.sent) counters.sentTotal = { increment: BigInt(delta.sent) };
    if (delta.failed) counters.failedTotal = { increment: BigInt(delta.failed) };
    if (delta.dropped) counters.droppedTotal = { increment: BigInt(delta.dropped) };
    if (delta.quarantined) counters.quarantinedTotal = { increment: BigInt(delta.quarantined) };
    if (delta.replayed) counters.replayedTotal = { increment: BigInt(delta.replayed) };
    if (delta.expired) counters.expiredTotal = { increment: BigInt(delta.expired) };
    const result = await this.prisma.securityAuditWebhookState.updateMany({
      where: { id: stateId, lockOwner: owner },
      data: {
        ...counters,
        ...(delta.cursor === undefined
          ? {}
          : { cursorCreatedAt: delta.cursor?.createdAt ?? null, cursorId: delta.cursor?.id ?? null }),
        ...(delta.pendingSince === undefined ? {} : { pendingSince: delta.pendingSince }),
        ...(delta.lastSuccessAt === undefined ? {} : { lastSuccessAt: delta.lastSuccessAt }),
        ...(delta.lastErrorCode === undefined ? {} : { lastErrorCode: delta.lastErrorCode }),
        // W3.85 (`BA-security-audit-webhook-10`): the reconciliation facts travel in
        // the same conditional UPDATE as the cursor, so the heartbeat, the attempted
        // cursor and the coverage digest can never describe a tick whose cursor was
        // dropped as stale.
        ...(delta.lastTickAt === undefined ? {} : { lastTickAt: delta.lastTickAt }),
        ...(delta.lastTickOutcome === undefined ? {} : { lastTickOutcome: delta.lastTickOutcome }),
        ...(delta.lastAttemptedAt === undefined ? {} : { lastAttemptedAt: delta.lastAttemptedAt }),
        ...(delta.lastAttemptedReached === undefined
          ? {}
          : {
              lastAttemptedCreatedAt: delta.lastAttemptedReached?.createdAt ?? null,
              lastAttemptedId: delta.lastAttemptedReached?.id ?? null,
            }),
        ...(delta.rangeDigest === undefined ? {} : { rangeDigest: delta.rangeDigest }),
        ...(delta.rangeDigestIncrement
          ? { rangeDigestEvents: { increment: BigInt(delta.rangeDigestIncrement) } }
          : {}),
        ...(delta.destinationFingerprint === undefined
          ? {}
          : { destinationFingerprint: delta.destinationFingerprint }),
      },
    });
    return result.count === 1;
  }

  /**
   * W3.45 (`BA-security-audit-webhook-07`): one transaction - the key id and its
   * moment land on the state row, and a `security.audit_webhook.key_rotated` row
   * lands in the audit log. The condition makes it idempotent: a second tick that
   * still sees the old id writes nothing, so the counter cannot drift.
   *
   * The audit metadata carries the two ids, the moment and whether a grace key
   * was present - **never the secret**, which is the point of an id.
   */
  async recordKeyRotation(input: AuditWebhookKeyRotationInput): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.securityAuditWebhookState.updateMany({
        where: {
          id: stateId,
          OR: [{ activeKeyId: null }, { activeKeyId: { not: input.keyId } }],
        },
        data: {
          activeKeyId: input.keyId,
          keyRotatedAt: input.now,
          keyRotationsTotal: { increment: 1 },
        },
      });
      if (updated.count === 0) return;
      await recordAuditEntry(transaction, {
        action: auditLogActions.securityAuditWebhookKeyRotated,
        entityType: auditLogEntityTypes.securityKey,
        entityId: input.keyId,
        actorUserId: null,
        metadata: {
          keyId: input.keyId,
          previousKeyId: input.previousKeyId,
          rotatedAt: input.now.toISOString(),
          graceKeyPresent: input.graceKeyPresent,
        },
      });
    });
  }

  /** Gives the row back. Only the owner can, so a late tick cannot unlock a new one. */
  async releaseLease(owner: string): Promise<void> {
    await this.prisma.securityAuditWebhookState.updateMany({
      where: { id: stateId, lockOwner: owner },
      data: { lockOwner: null, lockUntil: null },
    });
  }

  /**
   * W3.42 (`BA-security-audit-webhook-04`): the commit-safe settle bound.
   *
   * `AuditLog.createdAt` is `now()`, which in Postgres is the moment the writing
   * transaction **started**. A transaction still open here can therefore only
   * ever produce rows at or after its own `xact_start`, so `min(xact_start)` is
   * the newest instant that is safe to export past. Reading it from
   * `pg_stat_activity` costs one query per tick and needs no schema change and
   * no new column to keep in sync with the audit chain.
   *
   * Sessions whose `xact_start` the role cannot read (`pg_read_all_stats` is
   * not granted) are reported instead of ignored, so the delivery can say that
   * the bound is incomplete rather than claim a horizon it cannot see.
   */
  async openTransactions(): Promise<AuditWebhookOpenTransactions> {
    const rows = await this.prisma.$queryRaw<
      { oldest: Date | null; unreadable: bigint }[]
    >`SELECT min(xact_start) AS oldest,
             count(*) FILTER (WHERE xact_start IS NULL AND state <> 'idle') AS unreadable
        FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()`;
    const row = rows[0];
    return {
      oldest: row?.oldest ?? null,
      unreadable: Number(row?.unreadable ?? 0),
    };
  }

  async newestCursor(settledBefore: Date): Promise<AuditWebhookCursor | null> {
    const row = await this.prisma.auditLog.findFirst({
      where: {
        AND: [this.kindFilter(), { createdAt: { lte: settledBefore } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, createdAt: true },
    });
    return row === null ? null : { createdAt: row.createdAt, id: row.id };
  }

  async findBatch(cursor: AuditWebhookCursor, settledBefore: Date, take: number): Promise<AuditWebhookRow[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: {
        AND: [this.kindFilter(), { createdAt: { lte: settledBefore } }, this.afterCursor(cursor)],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
      select: {
        id: true,
        createdAt: true,
        action: true,
        entityType: true,
        entityId: true,
        actorUserId: true,
        requestId: true,
        metadata: true,
      },
    });
    return rows.filter((row: AuditWebhookRow) => isAuditWebhookAction(row.action));
  }

  async countAfter(cursor: AuditWebhookCursor, settledBefore: Date): Promise<number> {
    return this.prisma.auditLog.count({
      where: {
        AND: [this.kindFilter(), { createdAt: { lte: settledBefore } }, this.afterCursor(cursor)],
      },
    });
  }

  /**
   * W3.22: the natural key is `<fromId>..<toId>`, so the same range written twice
   * (a tick that crashed before moving the cursor) lands on one row.
   */
  async quarantineRange(input: AuditWebhookQuarantineInput): Promise<void> {
    const rangeKey = `${input.from.id}..${input.to.id}`;
    await this.prisma.securityAuditWebhookDeadLetter.upsert({
      where: { rangeKey },
      create: {
        rangeKey,
        fromCreatedAt: input.from.createdAt,
        fromId: input.from.id,
        toCreatedAt: input.to.createdAt,
        toId: input.to.id,
        eventCount: input.eventCount,
        firstEventId: input.firstEventId,
        lastEventId: input.lastEventId,
        reason: input.reason,
        lastErrorCode: input.lastErrorCode,
        expiresAt: input.expiresAt,
      },
      update: {},
    });
  }

  async listPendingQuarantine(take: number): Promise<readonly AuditWebhookQuarantineRange[]> {
    const rows = await this.prisma.securityAuditWebhookDeadLetter.findMany({
      where: { state: 'PENDING' },
      orderBy: [{ quarantinedAt: 'asc' }, { id: 'asc' }],
      take,
      select: {
        id: true,
        fromCreatedAt: true,
        fromId: true,
        toCreatedAt: true,
        toId: true,
        eventCount: true,
        expiresAt: true,
      },
    });
    return rows.map((row) => ({
      id: row.id,
      from: { createdAt: row.fromCreatedAt, id: row.fromId },
      to: { createdAt: row.toCreatedAt, id: row.toId },
      eventCount: row.eventCount,
      expiresAt: row.expiresAt,
    }));
  }

  async findQuarantineBatch(
    range: AuditWebhookQuarantineRange,
    after: AuditWebhookCursor,
    take: number,
  ): Promise<AuditWebhookRow[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: {
        AND: [
          this.kindFilter(),
          { createdAt: { lte: range.to.createdAt } },
          this.afterCursor(after),
          this.beforeOrAt(range.to),
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
      select: {
        id: true,
        createdAt: true,
        action: true,
        entityType: true,
        entityId: true,
        actorUserId: true,
        requestId: true,
        metadata: true,
      },
    });
    return rows.filter((row: AuditWebhookRow) => isAuditWebhookAction(row.action));
  }

  async markQuarantineAttempt(id: string): Promise<void> {
    await this.prisma.securityAuditWebhookDeadLetter.update({
      where: { id },
      data: { replayAttempts: { increment: 1 } },
    });
  }

  async markQuarantineReplayed(id: string, replayedEvents: number, now: Date): Promise<void> {
    await this.prisma.securityAuditWebhookDeadLetter.update({
      where: { id },
      data: { state: 'REPLAYED', replayedEvents, replayedAt: now, missingEvents: 0 },
    });
  }

  async markQuarantineExpired(id: string, missingEvents: number): Promise<void> {
    await this.prisma.securityAuditWebhookDeadLetter.update({
      where: { id },
      data: { state: 'EXPIRED', missingEvents },
    });
  }

  async countQuarantine(): Promise<AuditWebhookQuarantineCounts> {
    const [pending, expired] = await Promise.all([
      this.prisma.securityAuditWebhookDeadLetter.count({ where: { state: 'PENDING' } }),
      this.prisma.securityAuditWebhookDeadLetter.count({ where: { state: 'EXPIRED' } }),
    ]);
    return { pending, expired };
  }

  private beforeOrAt(cursor: AuditWebhookCursor) {
    return {
      OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lte: cursor.id } }],
    };
  }

  private kindFilter() {
    return {
      OR: securityAuditWebhookActionPrefixes.map((prefix) => ({
        action: { startsWith: prefix },
      })),
    };
  }

  private afterCursor(cursor: AuditWebhookCursor) {
    if (cursor.createdAt.getTime() === auditWebhookEpochCursor.createdAt.getTime() && cursor.id === '') {
      return {};
    }
    return {
      OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }],
    };
  }
}
