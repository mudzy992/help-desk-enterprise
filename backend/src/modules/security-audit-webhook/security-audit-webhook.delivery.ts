import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { settingKeys } from '../settings/setting-keys';
import { SettingsService } from '../settings/settings.service';
import {
  auditWebhookEpochCursor,
  buildAuditWebhookBatch,
  cursorOfRow,
  sameCursor,
  type AuditWebhookCursor,
  type AuditWebhookRow,
} from './security-audit-webhook.batch';
import {
  securityAuditWebhookBatchSize,
  securityAuditWebhookGiveUpMilliseconds,
  securityAuditWebhookLeaseMilliseconds,
  securityAuditWebhookMaxBatchesPerTick,
  securityAuditWebhookMaxReplayRangesPerTick,
  securityAuditWebhookPayloadQuarantineReason,
  securityAuditWebhookQuarantineReason,
  securityAuditWebhookQuarantineRetentionMilliseconds,
  securityAuditWebhookSettleMilliseconds,
} from './security-audit-webhook.constants';
import type { AuditWebhookPoster } from './security-audit-webhook.poster';
import {
  advanceAuditWebhookCursor,
  isEmptyAuditWebhookDelta,
  type AuditWebhookStateDelta,
} from './security-audit-webhook.lease';
import {
  resolveAuditWebhookSettledBefore,
  type AuditWebhookOpenTransactions,
} from './security-audit-webhook.settle';
import { auditWebhookKeyId } from './security-audit-webhook.key';
import {
  prepareAuditWebhookBatch,
  type AuditWebhookOutboundEvent,
} from './security-audit-webhook.payload';
import {
  destinationFingerprint,
  foldCoverageDigest,
} from './security-audit-webhook.reconciliation';
import {
  asSecurityAuditWebhookTickError,
  securityAuditWebhookTickErrorCodes,
  SecurityAuditWebhookTickError,
} from './security-audit-webhook.tick-error';

export const securityAuditWebhookStoreToken = 'SECURITY_AUDIT_WEBHOOK_STORE';
export const securityAuditWebhookPosterToken = 'SECURITY_AUDIT_WEBHOOK_POSTER';

export type AuditWebhookState = {
  readonly cursor: AuditWebhookCursor | null;
  readonly pendingSince: Date | null;
  readonly sentTotal: bigint;
  readonly failedTotal: bigint;
  readonly droppedTotal: bigint;
  readonly lastSuccessAt: Date | null;
  readonly lastErrorCode: string | null;
  /** W3.22: ranges written to the quarantine, replayed from it and terminally expired. */
  readonly quarantinedTotal: bigint;
  readonly replayedTotal: bigint;
  readonly expiredTotal: bigint;
  /** W3.43: who owns the row, and until when. See `security-audit-webhook.lease.ts`. */
  readonly lockOwner: string | null;
  readonly lockUntil: Date | null;
  /** W3.45: the key id the export signs with, when it changed and how often. */
  readonly activeKeyId: string | null;
  readonly keyRotatedAt: Date | null;
  readonly keyRotationsTotal: bigint;
  /**
   * W3.85 (`BA-security-audit-webhook-10`): the reconciliation facts, read back so
   * the next tick can chain onto them (`rangeDigest`) instead of starting over.
   */
  readonly lastTickAt: Date | null;
  readonly lastTickOutcome: string | null;
  readonly lastAttemptedAt: Date | null;
  readonly lastAttemptedCreatedAt: Date | null;
  readonly lastAttemptedId: string | null;
  readonly rangeDigest: string | null;
  readonly rangeDigestEvents: bigint;
  readonly destinationFingerprint: string | null;
};

/** W3.22: a skipped cursor range waiting for replay. */
export type AuditWebhookQuarantineRange = {
  readonly id: string;
  readonly from: AuditWebhookCursor;
  readonly to: AuditWebhookCursor;
  readonly eventCount: number;
  readonly expiresAt: Date;
};

export type AuditWebhookQuarantineInput = {
  readonly from: AuditWebhookCursor;
  readonly to: AuditWebhookCursor;
  readonly eventCount: number;
  readonly firstEventId: string;
  readonly lastEventId: string;
  readonly reason: string;
  readonly lastErrorCode: string;
  readonly expiresAt: Date;
};

export type AuditWebhookQuarantineCounts = {
  readonly pending: number;
  readonly expired: number;
};

export interface AuditWebhookStore {
  loadState(): Promise<AuditWebhookState>;
  /**
   * W3.43 (`BA-security-audit-webhook-05`): one conditional UPDATE that claims
   * the state row for `owner` until `now + ttl`. `false` means another tick owns
   * it, and this one must do nothing at all.
   */
  acquireLease(owner: string, now: Date, ttlMilliseconds: number): Promise<boolean>;
  /**
   * Writes only while `owner` still holds the lease; `false` means the lease was
   * lost while the tick worked, so its result must not reach the row.
   */
  commitState(owner: string, delta: AuditWebhookStateDelta): Promise<boolean>;
  releaseLease(owner: string): Promise<void>;
  /**
   * W3.45 (`BA-security-audit-webhook-07`): records that the export now signs
   * with a different key - the id, the moment and an audit row that carries the
   * ids only. Idempotent: a second call for the same key writes nothing.
   */
  recordKeyRotation(input: AuditWebhookKeyRotationInput): Promise<void>;
  /**
   * W3.42 (`BA-security-audit-webhook-04`): transactions still open in this
   * database, so the settle bound is a fact about commit order instead of a
   * guess about wall-clock lag.
   */
  openTransactions(): Promise<AuditWebhookOpenTransactions>;
  /** Cursor of the newest exported-kind row that is settled, or null when there is none. */
  newestCursor(settledBefore: Date): Promise<AuditWebhookCursor | null>;
  findBatch(cursor: AuditWebhookCursor, settledBefore: Date, take: number): Promise<AuditWebhookRow[]>;
  countAfter(cursor: AuditWebhookCursor, settledBefore: Date): Promise<number>;

  /**
   * W3.22: records the range the give-up is about to skip. Idempotent per range,
   * so a crash between this write and the cursor move cannot duplicate it.
   */
  quarantineRange(input: AuditWebhookQuarantineInput): Promise<void>;
  /** Oldest pending ranges, including those already past their retention. */
  listPendingQuarantine(take: number): Promise<readonly AuditWebhookQuarantineRange[]>;
  /** Rows of one range after `after`, ascending; empty when the audit rows are gone. */
  findQuarantineBatch(
    range: AuditWebhookQuarantineRange,
    after: AuditWebhookCursor,
    take: number,
  ): Promise<AuditWebhookRow[]>;
  markQuarantineAttempt(id: string): Promise<void>;
  markQuarantineReplayed(id: string, replayedEvents: number, now: Date): Promise<void>;
  markQuarantineExpired(id: string, missingEvents: number): Promise<void>;
  countQuarantine(): Promise<AuditWebhookQuarantineCounts>;
}

export type AuditWebhookKeyRotationInput = {
  readonly keyId: string;
  readonly previousKeyId: string | null;
  readonly graceKeyPresent: boolean;
  readonly now: Date;
};

export type AuditWebhookConfig = {
  readonly enabled: boolean;
  readonly url: string;
  readonly secret: string;
  /**
   * W3.45 (`BA-security-audit-webhook-07`): the key still accepted during a
   * rotation window. Empty outside it; when set, a batch the endpoint rejects
   * with 401/403 is retried once with this key, so a rotation cannot turn into a
   * failed streak that ends in a quarantine.
   */
  readonly previousSecret: string;
  /**
   * W3.23 (`BA-security-audit-webhook-02`): when the `enabled` setting was
   * written - the durable activation watermark. It is the setting row's own
   * `updatedAt`, so it commits with the value and survives a restart; the worker
   * starts the first export from it instead of from "now minus settle".
   */
  readonly enabledSince: Date | null;
  /** W3.21: plaintext transport is a documented risk exception, off by default. */
  readonly allowInsecureHttp: boolean;
  /** W3.21: explicit egress allowlist (hostnames and/or CIDR blocks). */
  readonly allowedTargets: string;
};

export type AuditWebhookRoundResult =
  | { readonly status: 'disabled' }
  /** W3.43: another tick holds the lease; this one did not touch anything. */
  | { readonly status: 'busy' }
  /** W3.43: the lease was lost mid-tick, so nothing was committed. */
  | { readonly status: 'conflict' }
  | { readonly status: 'idle' }
  | { readonly status: 'sent'; readonly events: number }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly dropped: number;
    };

/** Reads the three settings of the export; the secret goes through the internal-use reader. */
@Injectable()
export class SecurityAuditWebhookConfigLoader {
  constructor(
    private readonly settings: SettingsService,
    private readonly prisma: PrismaService,
  ) {}

  async load(): Promise<AuditWebhookConfig> {
    const [enabledRow, url, secret, previousSecret, allowedTargets, allowInsecureHttp] = await Promise.all([
      this.prisma.appSetting.findUnique({
        where: { key: settingKeys.privateSecurityAuditWebhookEnabled },
        select: { value: true, updatedAt: true },
      }),
      this.settings.getSetting(settingKeys.privateSecurityAuditWebhookUrl),
      this.settings.getSecretForInternalUse(settingKeys.privateSecurityAuditWebhookSecret),
      this.settings.getSecretForInternalUse(settingKeys.privateSecurityAuditWebhookSecretPrevious),
      this.settings.getSetting(settingKeys.privateSecurityAuditWebhookAllowedTargets),
      this.settings.getSetting(settingKeys.privateSecurityAuditWebhookAllowInsecureHttp),
    ]);
    const enabled = enabledRow?.value === true;
    return {
      enabled,
      // W3.23: the watermark exists only while the switch is on, and it is the
      // moment the operator's change committed - not the moment a tick noticed.
      enabledSince: enabled ? (enabledRow?.updatedAt ?? null) : null,
      url: typeof url === 'string' ? url : '',
      secret: typeof secret === 'string' ? secret : '',
      previousSecret: typeof previousSecret === 'string' ? previousSecret : '',
      allowedTargets: typeof allowedTargets === 'string' ? allowedTargets : '',
      allowInsecureHttp: allowInsecureHttp === true,
    };
  }
}

/**
 * Paket 5.4.2 (stavka 3): one tick of the export. Rows are sent in ascending
 * order; the cursor moves only after the endpoint answered 2xx. A failure keeps
 * the cursor and the next tick retries the same batch. When a failure streak
 * has lasted longer than the give-up window, every pending row is dropped
 * (counted in `droppedTotal`) and the cursor jumps to the newest settled row.
 * While the export is off the cursor follows the newest row, so switching it on
 * later never sends the events of the time it was off (no backfill).
 */
@Injectable()
export class SecurityAuditWebhookDelivery {
  private readonly logger = new Logger('SecurityAuditWebhook');

  constructor(
    @Inject(securityAuditWebhookStoreToken)
    private readonly store: AuditWebhookStore,
    private readonly configLoader: SecurityAuditWebhookConfigLoader,
    @Inject(securityAuditWebhookPosterToken)
    private readonly post: AuditWebhookPoster,
  ) {}

  async runTick(now: Date = new Date()): Promise<AuditWebhookRoundResult> {
    const owner = randomUUID();
    // W3.43 (`BA-security-audit-webhook-05`): the tick owns the state row before
    // it reads it. `loadState` creates the row when it is missing, which is why
    // it runs first - `acquireLease` is an UPDATE and cannot create.
    let initial: AuditWebhookState;
    try {
      initial = await this.store.loadState();
      if (!(await this.store.acquireLease(owner, now, securityAuditWebhookLeaseMilliseconds))) {
        // Another tick is working. Doing nothing is the correct behaviour: it will
        // commit its own cursor and counters, and this one would only double-count.
        return { status: 'busy' };
      }
    } catch (error) {
      // W3.44 (`BA-security-audit-webhook-06`): nothing durable can be written
      // when the state row itself is unreachable - the failed job and the
      // database probe carry this one.
      throw asSecurityAuditWebhookTickError(error);
    }
    try {
      return await this.runOwnedTick(owner, initial, now);
    } catch (error) {
      // W3.44: the tick failed, and we still own the row, so the failure becomes
      // durable - `pendingSince`/`failedTotal`/`lastErrorCode` are exactly what
      // the status card and the stalled alarm read. Then the error goes on to
      // BullMQ, which is what makes the retry and the failed set real.
      await this.recordTickFailure(owner, initial, error, now);
      throw asSecurityAuditWebhookTickError(error);
    } finally {
      await this.store.releaseLease(owner);
    }
  }

  /** Best effort by design: a failure to record a failure must not mask it. */
  private async recordTickFailure(
    owner: string,
    initial: AuditWebhookState,
    error: unknown,
    now: Date,
  ): Promise<void> {
    const code = asSecurityAuditWebhookTickError(error).code;
    try {
      await this.store.commitState(owner, {
        pendingSince: initial.pendingSince ?? now,
        failed: 1,
        lastErrorCode: code,
        // W3.85: a failed tick is still a tick. Without this the heartbeat would
        // stop exactly when the operator needs it most.
        lastTickAt: now,
        lastTickOutcome: 'failed',
        lastAttemptedAt: now,
      });
    } catch (recordError) {
      this.logger.error(
        `security_audit_webhook_tick_failure_not_recorded code=${code} cause=${
          recordError instanceof Error ? recordError.name : 'unknown'
        }`,
      );
    }
  }

  /**
   * The tick itself, running as the lease owner. Reads the state loaded before
   * the lease and commits the difference at the end, so a `loadState` that raced
   * the previous tick's commit cannot overwrite newer numbers.
   */
  private async runOwnedTick(
    owner: string,
    initial: AuditWebhookState,
    now: Date,
  ): Promise<AuditWebhookRoundResult> {
    // W3.44: a settings read is its own failure class - the endpoint and the
    // secret are configuration, not database health, and the operator fixes them
    // in a different place.
    let config: AuditWebhookConfig;
    try {
      config = await this.configLoader.load();
    } catch (error) {
      throw new SecurityAuditWebhookTickError(securityAuditWebhookTickErrorCodes.settings, error);
    }
    // W3.42: `now - settle` stays the floor, but a transaction that is still
    // open can commit a row older than that floor (`createdAt` is the
    // transaction start). Its `xact_start` is the real horizon, so the cursor
    // never moves past a row that has not committed yet.
    const openTransactions = await this.store.openTransactions();
    if (openTransactions.unreadable > 0) {
      this.logger.warn(
        `security_audit_webhook_settle_unreadable=${openTransactions.unreadable}`,
      );
    }
    const settledBefore = resolveAuditWebhookSettledBefore({
      now,
      settleMilliseconds: securityAuditWebhookSettleMilliseconds,
      openTransactions,
    });
    let state = initial;
    // W3.85: what this tick tried to reach and what it actually exported. Both are
    // facts of the attempt, not of the outcome - a failed POST still moved the
    // attempt forward, and that is what `lastAttempt` reports.
    let attemptedThrough: AuditWebhookCursor | null = null;
    const exportedIds: string[] = [];

    if (!config.enabled || config.url === '' || config.secret === '') {
      const next = (await this.store.newestCursor(settledBefore)) ?? state.cursor ?? auditWebhookEpochCursor;
      if (!sameCursor(next, state.cursor) || state.pendingSince !== null) {
        await this.store.commitState(owner, {
          cursor: advanceAuditWebhookCursor(initial.cursor, next),
          pendingSince: null,
          lastTickAt: now,
          lastTickOutcome: 'disabled',
        });
      }
      return { status: 'disabled' };
    }

    if (state.cursor === null) {
      // W3.23 (`BA-security-audit-webhook-02`): the first export starts at the
      // **activation** watermark, not at "now minus settle". Everything the
      // operator's switch promised - events written after they confirmed it -
      // is exported, however late the first tick (or the worker restart) comes.
      // One millisecond back on purpose: a row written in the same millisecond
      // as the activation is exported again rather than skipped, because a
      // duplicate is recoverable and a missing security event is not.
      const anchor =
        config.enabledSince === null
          ? settledBefore
          : new Date(config.enabledSince.getTime() - 1);
      state = {
        ...state,
        cursor: (await this.store.newestCursor(anchor)) ?? auditWebhookEpochCursor,
      };
    }

    let sentEvents = 0;
    let failure: { code: string; dropped: number } | null = null;
    // W3.46: a range written by *this* tick must not be replayed by it. The row
    // is already handled (quarantined) and a replay would send the rows behind it
    // a second time - a duplicate is recoverable at the receiver, but there is no
    // reason to produce one.
    const quarantinedThisTick = new Set<string>();
    for (let batchIndex = 0; batchIndex < securityAuditWebhookMaxBatchesPerTick; batchIndex += 1) {
      const cursor = state.cursor ?? auditWebhookEpochCursor;
      const rows = await this.store.findBatch(cursor, settledBefore, securityAuditWebhookBatchSize);
      if (rows.length === 0) {
        if (state.pendingSince !== null) state = { ...state, pendingSince: null };
        break;
      }
      if (batchIndex === 0) {
        // W3.45 (`BA-security-audit-webhook-07`): the state row knows which key
        // the export signs with. A tick that finds a different one records the
        // rotation (id and time, never the secret) and writes the audit row that
        // proves it. Recorded here, not before the guard: a disabled export
        // signs nothing, so it must not claim a key.
        const rotatedKeyId = await this.recordKeyRotationIfChanged(owner, state, config, now);
        if (rotatedKeyId) {
          this.logger.log(`security_audit_webhook_key_rotated key_id=${rotatedKeyId}`);
        }
      }
      // W3.46 (`BA-security-audit-webhook-08`): the batch is what passed the
      // outbound contract - schema allowlist, redaction and byte budget - and it
      // is always a prefix of `rows`. A row that cannot leave is quarantined on
      // its own (same table as W3.22, one row) before the cursor moves past it,
      // so a bad payload costs that event and nothing else.
      const prepared = prepareAuditWebhookBatch(rows);
      attemptedThrough = cursorOfRow(rows[rows.length - 1]);
      if (prepared.redactedKeys > 0 || prepared.droppedKeys > 0) {
        this.logger.warn(
          `security_audit_webhook_payload_redacted keys=${prepared.redactedKeys} dropped=${prepared.droppedKeys}`,
        );
      }
      if (prepared.events.length === 0) {
        const rejected = prepared.rejected;
        if (rejected === null) break;
        await this.store.quarantineRange({
          from: cursorOfRow(rejected.row),
          to: cursorOfRow(rejected.row),
          eventCount: 1,
          firstEventId: rejected.row.id,
          lastEventId: rejected.row.id,
          reason: securityAuditWebhookPayloadQuarantineReason,
          lastErrorCode: rejected.code,
          expiresAt: new Date(now.getTime() + securityAuditWebhookQuarantineRetentionMilliseconds),
        });
        quarantinedThisTick.add(rejected.row.id);
        this.logger.warn(
          `security_audit_webhook_payload_rejected id=${rejected.row.id} code=${rejected.code}`,
        );
        state = {
          ...state,
          cursor: cursorOfRow(rejected.row),
          failedTotal: state.failedTotal,
          droppedTotal: state.droppedTotal + 1n,
          quarantinedTotal: state.quarantinedTotal + 1n,
        };
        continue;
      }

      const result = await this.postBatch(config, config.secret, prepared.events, now);
      if (result.ok) {
        const last = prepared.rows[prepared.rows.length - 1];
        sentEvents += prepared.events.length;
        exportedIds.push(...prepared.events.map((event) => event.id));
        state = {
          ...state,
          cursor: cursorOfRow(last),
          pendingSince: null,
          sentTotal: state.sentTotal + BigInt(prepared.events.length),
          lastSuccessAt: now,
          lastErrorCode: null,
        };
        // A body budget or a rejected row behind the prefix leaves work for the
        // next iteration even when the page was short; a full page does too.
        if (
          rows.length < securityAuditWebhookBatchSize &&
          prepared.rejected === null &&
          !prepared.closedByBytes
        ) {
          break;
        }
        continue;
      }

      const pendingSince = state.pendingSince ?? now;
      const failedTotal = state.failedTotal + 1n;
      if (now.getTime() - pendingSince.getTime() >= securityAuditWebhookGiveUpMilliseconds) {
        const dropped = await this.store.countAfter(cursor, settledBefore);
        const jumpTo = (await this.store.newestCursor(settledBefore)) ?? cursor;
        // W3.22 (`BA-security-audit-webhook-01`): the skipped range is written
        // down **before** the cursor moves past it. A crash between the two
        // leaves either the old cursor (retried) or a quarantine row for a range
        // the next tick will not re-send - never a silent skip.
        await this.store.quarantineRange({
          from: cursor,
          to: jumpTo,
          eventCount: dropped,
          firstEventId: rows[0].id,
          lastEventId: jumpTo.id,
          reason: securityAuditWebhookQuarantineReason,
          lastErrorCode: result.code,
          expiresAt: new Date(now.getTime() + securityAuditWebhookQuarantineRetentionMilliseconds),
        });
        state = {
          ...state,
          cursor: jumpTo,
          pendingSince: null,
          failedTotal,
          droppedTotal: state.droppedTotal + BigInt(dropped),
          quarantinedTotal: state.quarantinedTotal + 1n,
          lastErrorCode: result.code,
        };
        failure = { code: result.code, dropped };
      } else {
        state = {
          ...state,
          pendingSince,
          failedTotal,
          lastErrorCode: result.code,
        };
        failure = { code: result.code, dropped: 0 };
      }
      break;
    }

    // W3.22: only a healthy tick drains the quarantine - replaying into a dead
    // endpoint would just move the same failure around.
    let replayedEvents = 0;
    if (failure === null) {
      const replay = await this.replayQuarantine(config, now, quarantinedThisTick);
      replayedEvents = replay.events;
      if (replay.ranges > 0 || replay.expired > 0) {
        state = {
          ...state,
          replayedTotal: state.replayedTotal + BigInt(replay.ranges),
          expiredTotal: state.expiredTotal + BigInt(replay.expired),
        };
      }
      if (replay.expired > 0) {
        this.logger.warn(`security_audit_webhook_quarantine_expired=${replay.expired}`);
      }
      if (replay.events > 0) {
        this.logger.log(`security_audit_webhook_replayed=${replay.events} ranges=${replay.ranges}`);
      }
    }

    const deliveredNow = advanceAuditWebhookCursor(initial.cursor, state.cursor);
    const digest =
      exportedIds.length === 0 ? initial.rangeDigest : foldCoverageDigest(initial.rangeDigest, exportedIds);
    const delta: AuditWebhookStateDelta = {
      cursor: deliveredNow,
      pendingSince: state.pendingSince,
      lastSuccessAt: state.lastSuccessAt,
      lastErrorCode: state.lastErrorCode,
      // W3.85: the heartbeat names what this tick did, not what the card hopes it did.
      lastTickAt: now,
      lastTickOutcome:
        failure !== null ? 'failed' : exportedIds.length > 0 ? 'delivered' : 'idle',
      lastAttemptedAt: now,
      lastAttemptedReached: attemptedThrough,
      rangeDigest: digest ?? undefined,
      rangeDigestIncrement: exportedIds.length,
      // Only when something actually left: the epoch is the destination the cursor
      // was built against, so it belongs to a delivered tick, not to a probe.
      destinationFingerprint:
        exportedIds.length > 0 ? destinationFingerprint(config.url) : undefined,
      sent: Number(state.sentTotal - initial.sentTotal),
      failed: Number(state.failedTotal - initial.failedTotal),
      dropped: Number(state.droppedTotal - initial.droppedTotal),
      quarantined: Number(state.quarantinedTotal - initial.quarantinedTotal),
      replayed: Number(state.replayedTotal - initial.replayedTotal),
      expired: Number(state.expiredTotal - initial.expiredTotal),
    };
    if (!isEmptyAuditWebhookDelta(delta)) {
      const committed = await this.store.commitState(owner, delta);
      if (!committed) {
        // The lease was taken over while this tick worked (it stalled past the
        // TTL). Its cursor and counters are stale by definition, so they are
        // dropped instead of written; the next tick re-reads the rows.
        this.logger.warn('security_audit_webhook_state_conflict');
        return { status: 'conflict' };
      }
    }
    if (failure !== null) {
      this.logger.warn(
        `security_audit_webhook_failed code=${failure.code} quarantined=${failure.dropped} pending_since=${state.pendingSince?.toISOString() ?? 'none'}`,
      );
      return { status: 'failed', code: failure.code, dropped: failure.dropped };
    }
    if (sentEvents > 0 || replayedEvents > 0) {
      this.logger.log(`security_audit_webhook_sent=${sentEvents + replayedEvents}`);
      return { status: 'sent', events: sentEvents + replayedEvents };
    }
    return { status: 'idle' };
  }

  /**
   * W3.45: returns the key id when it changed, so the caller can log it once.
   * A tick that records a rotation does **not** touch the cursor: the backlog is
   * signed with whichever key is active and re-signed is never needed, so a
   * rotation cannot drop or duplicate a row.
   */
  private async recordKeyRotationIfChanged(
    _owner: string,
    initial: AuditWebhookState,
    config: AuditWebhookConfig,
    now: Date,
  ): Promise<string | null> {
    if (config.secret === '') return null;
    const keyId = auditWebhookKeyId(config.secret);
    if (keyId === initial.activeKeyId) return null;
    await this.store.recordKeyRotation({
      keyId,
      previousKeyId: initial.activeKeyId,
      graceKeyPresent: config.previousSecret !== '',
      now,
    });
    return keyId;
  }

  /**
   * W3.45: sends one batch, and if the endpoint rejects the **key** (401/403)
   * while a previous secret is still configured, tries that key once. The
   * receiver holds both keys for the length of the rotation window; without this
   * the first tick after a rotation would start a failure streak that ends in a
   * quarantine after 24 h.
   */
  private async postBatch(
    config: AuditWebhookConfig,
    secret: string,
    events: readonly AuditWebhookOutboundEvent[],
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly usedGraceKey: boolean }
    | { readonly ok: false; readonly code: string; readonly usedGraceKey: boolean }
  > {
    const targetPolicy = {
      allowInsecureHttp: config.allowInsecureHttp,
      allowedTargets: config.allowedTargets,
    };
    const first = await this.post({
      url: config.url,
      secret,
      body: buildAuditWebhookBatch(events, now),
      now,
      targetPolicy,
    });
    if (first.ok) return { ok: true, usedGraceKey: false };
    const keyRejected = first.code === 'HTTP_401' || first.code === 'HTTP_403';
    if (!keyRejected || config.previousSecret === '' || config.previousSecret === secret) {
      return { ok: false, code: first.code, usedGraceKey: false };
    }
    this.logger.warn('security_audit_webhook_key_grace_used');
    const retry = await this.post({
      url: config.url,
      secret: config.previousSecret,
      body: buildAuditWebhookBatch(events, now),
      now,
      targetPolicy,
    });
    return retry.ok
      ? { ok: true, usedGraceKey: true }
      : { ok: false, code: retry.code, usedGraceKey: true };
  }

  /**
   * W3.22 (`BA-security-audit-webhook-01`): sends the quarantined ranges again.
   *
   * Bounded per tick, oldest first, and it stops at the first failure so a
   * receiver that went down again keeps its remaining ranges `PENDING`. A range
   * past its retention - or one whose audit rows are gone - becomes `EXPIRED`
   * with the number of events that could not be replayed, instead of pretending
   * they were delivered.
   */
  private async replayQuarantine(
    config: AuditWebhookConfig,
    now: Date,
    skipFromIds: ReadonlySet<string> = new Set(),
  ): Promise<{ ranges: number; events: number; expired: number }> {
    const ranges = await this.store.listPendingQuarantine(securityAuditWebhookMaxReplayRangesPerTick);
    let replayedRanges = 0;
    let replayedEvents = 0;
    let expired = 0;
    for (const range of ranges) {
      if (skipFromIds.has(range.from.id)) continue;
      if (range.expiresAt.getTime() <= now.getTime()) {
        await this.store.markQuarantineExpired(range.id, range.eventCount);
        expired += 1;
        continue;
      }
      let after = range.from;
      let sent = 0;
      let exhausted = false;
      let failed = false;
      let blockedByPayload = false;
      for (let page = 0; page < securityAuditWebhookMaxBatchesPerTick; page += 1) {
        const rows = await this.store.findQuarantineBatch(range, after, securityAuditWebhookBatchSize);
        if (rows.length === 0) {
          exhausted = true;
          break;
        }
        // W3.46: a replayed range passes the same outbound contract as a fresh
        // one. A range that the contract refuses is *not* marked replayed - it
        // stays pending with an attempt, and the next range still gets its turn,
        // so one poisoned range cannot block the replay queue behind it.
        const prepared = prepareAuditWebhookBatch(rows);
        if (prepared.events.length === 0) {
          await this.store.markQuarantineAttempt(range.id);
          this.logger.warn(
            `security_audit_webhook_payload_rejected id=${prepared.rejected?.row.id ?? rows[0].id} code=${prepared.rejected?.code ?? 'UNKNOWN'}`,
          );
          blockedByPayload = true;
          break;
        }
        const result = await this.postBatch(config, config.secret, prepared.events, now);
        if (!result.ok) {
          await this.store.markQuarantineAttempt(range.id);
          failed = true;
          break;
        }
        sent += prepared.events.length;
        after = cursorOfRow(prepared.rows[prepared.rows.length - 1]);
        if (rows.length < securityAuditWebhookBatchSize && prepared.rejected === null && !prepared.closedByBytes) {
          exhausted = true;
          break;
        }
      }
      if (blockedByPayload) continue;
      if (failed) break;
      if (sent >= range.eventCount) {
        await this.store.markQuarantineReplayed(range.id, sent, now);
        replayedRanges += 1;
        replayedEvents += sent;
        continue;
      }
      if (exhausted) {
        // The range cannot be completed: the audit rows no longer exist (or there
        // were fewer than the range claimed). Terminal, and the gap is recorded.
        await this.store.markQuarantineExpired(range.id, Math.max(0, range.eventCount - sent));
        expired += 1;
        replayedEvents += sent;
      }
    }
    return { ranges: replayedRanges, events: replayedEvents, expired };
  }
}
