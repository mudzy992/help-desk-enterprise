import {
  buildAuditWebhookReconciliation,
  type SecurityAuditWebhookReconciliation,
} from './security-audit-webhook.reconciliation';

/**
 * Paket 5.4.2 (stavka 4): the read model of the audit webhook export for the
 * Security metrics card. It holds only numbers, a state word, the last error
 * code and timestamps - never the address, the secret or a response body.
 *
 * Kept free of Prisma and Nest imports so the rules are testable on their own.
 */

export type SecurityAuditWebhookStatusState = 'disabled' | 'ok' | 'failing';

export type SecurityAuditWebhookQuarantine = {
  /** Ranges the give-up skipped and that still wait for a replay. */
  readonly pending: number;
  /** Ranges that reached the retention boundary without being replayed. */
  readonly expired: number;
  readonly quarantinedTotal: number;
  readonly replayedTotal: number;
  readonly expiredTotal: number;
  /** W3.45: `null` until the first tick records the key it signs with. */
  readonly activeKeyId?: string | null;
  readonly keyRotatedAt?: Date | null;
  readonly keyRotationsTotal?: number;
  /** W3.85: reconciliation facts; absent on a row that predates them. */
  readonly cursorCreatedAt?: Date | null;
  readonly cursorId?: string | null;
  readonly lastTickAt?: Date | null;
  readonly lastTickOutcome?: string | null;
  readonly lastAttemptedAt?: Date | null;
  readonly lastAttemptedCreatedAt?: Date | null;
  readonly lastAttemptedId?: string | null;
  readonly rangeDigest?: string | null;
  readonly rangeDigestEvents?: number;
  readonly destinationFingerprint?: string | null;
};

export type SecurityAuditWebhookStatus = {
  readonly state: SecurityAuditWebhookStatusState;
  /** First failed delivery of the current streak, ISO time; `null` when nothing is pending. */
  readonly pendingSince: string | null;
  readonly pendingMinutes: number | null;
  readonly sentTotal: number;
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastSuccessAt: string | null;
  /**
   * Error code of the last failed delivery, `null` after a success. W3.21 added
   * the egress-policy codes (`INSECURE_HTTP`, `BLOCKED_TARGET`, `DNS_FAILED`,
   * `REDIRECT_REFUSED`) next to `HTTP_<status>`, `TIMEOUT`, `NETWORK` and
   * `INVALID_URL`; the address itself is never part of it. W3.44 added the
   * infrastructure codes `TICK_SETTINGS_ERROR`, `TICK_STATE_DB_ERROR` and
   * `TICK_UNEXPECTED`: a tick that never got as far as a POST is a failure the
   * card must show, not a log line.
   */
  readonly lastErrorCode: string | null;
  /**
   * W3.22 (`BA-security-audit-webhook-01`): what the quarantine holds. A skipped
   * range is the one fact an operator must be able to see - it used to be a
   * counter increment and nothing else.
   */
  readonly quarantine: SecurityAuditWebhookQuarantine;
  /**
   * W3.45 (`BA-security-audit-webhook-07`): which signing key the export uses,
   * when it changed and how often. The id, never the secret.
   */
  readonly key: SecurityAuditWebhookKeyStatus;
  /**
   * W3.85 (`BA-security-audit-webhook-10`): **up to which event** the receiver is
   * complete, how far behind the cursor is, whether the worker is still ticking,
   * which destination epoch the cursor belongs to and the digest of what was
   * exported. `state: ok` says the last POST worked; this says what it covered.
   */
  readonly reconciliation: SecurityAuditWebhookReconciliation;
  readonly generatedAt: string;
};

export type SecurityAuditWebhookKeyStatus = {
  readonly id: string | null;
  readonly rotatedAt: string | null;
  readonly rotations: number;
};

export type AuditWebhookStatusStateRow = {
  readonly pendingSince: Date | null;
  readonly sentTotal: number;
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastSuccessAt: Date | null;
  readonly lastErrorCode: string | null;
  readonly quarantinedTotal: number;
  readonly replayedTotal: number;
  readonly expiredTotal: number;
  /** W3.45: `null` until the first tick records the key it signs with. */
  readonly activeKeyId?: string | null;
  readonly keyRotatedAt?: Date | null;
  readonly keyRotationsTotal?: number;
  /** W3.85: reconciliation facts; absent on a row that predates them. */
  readonly cursorCreatedAt?: Date | null;
  readonly cursorId?: string | null;
  readonly lastTickAt?: Date | null;
  readonly lastTickOutcome?: string | null;
  readonly lastAttemptedAt?: Date | null;
  readonly lastAttemptedCreatedAt?: Date | null;
  readonly lastAttemptedId?: string | null;
  readonly rangeDigest?: string | null;
  readonly rangeDigestEvents?: number;
  readonly destinationFingerprint?: string | null;
};

const minuteMs = 60_000;

export function buildAuditWebhookStatus(input: {
  readonly enabled: boolean;
  readonly now: Date;
  readonly state: AuditWebhookStatusStateRow | null;
  /** Live counts of the dead-letter table; absent means "nothing quarantined". */
  readonly quarantine?: { readonly pending: number; readonly expired: number };
  /** W3.85: exportable events behind the cursor, and when the oldest one was written. */
  readonly backlog?: { readonly events: number; readonly oldestAt: Date | null };
  /** W3.85: the scheduler interval, so "stale" means "three ticks late". */
  readonly tickIntervalMinutes?: number;
}): SecurityAuditWebhookStatus {
  const { enabled, now, state } = input;
  // A switched-off export is not failing, even if a pending mark was left behind
  // (the delivery clears it on its next tick; this keeps the card honest meanwhile).
  const pendingSince = enabled ? (state?.pendingSince ?? null) : null;
  const stateWord: SecurityAuditWebhookStatusState = !enabled ? 'disabled' : pendingSince === null ? 'ok' : 'failing';
  return {
    state: stateWord,
    pendingSince: pendingSince === null ? null : pendingSince.toISOString(),
    pendingMinutes:
      pendingSince === null ? null : Math.max(0, Math.floor((now.getTime() - pendingSince.getTime()) / minuteMs)),
    sentTotal: state?.sentTotal ?? 0,
    failedTotal: state?.failedTotal ?? 0,
    droppedTotal: state?.droppedTotal ?? 0,
    lastSuccessAt: state?.lastSuccessAt ? state.lastSuccessAt.toISOString() : null,
    lastErrorCode: state?.lastErrorCode ?? null,
    quarantine: {
      pending: input.quarantine?.pending ?? 0,
      expired: input.quarantine?.expired ?? 0,
      quarantinedTotal: state?.quarantinedTotal ?? 0,
      replayedTotal: state?.replayedTotal ?? 0,
      expiredTotal: state?.expiredTotal ?? 0,
    },
    key: {
      id: state?.activeKeyId ?? null,
      rotatedAt: state?.keyRotatedAt ? state.keyRotatedAt.toISOString() : null,
      rotations: state?.keyRotationsTotal ?? 0,
    },
    reconciliation: buildAuditWebhookReconciliation({
      now,
      state:
        state === null
          ? null
          : {
              cursor:
                state.cursorCreatedAt && state.cursorId
                  ? { createdAt: state.cursorCreatedAt, id: state.cursorId }
                  : null,
              lastTickAt: state.lastTickAt,
              lastTickOutcome: state.lastTickOutcome,
              lastAttemptedAt: state.lastAttemptedAt,
              lastAttemptedCreatedAt: state.lastAttemptedCreatedAt,
              lastAttemptedId: state.lastAttemptedId,
              rangeDigest: state.rangeDigest,
              rangeDigestEvents: state.rangeDigestEvents,
              destinationFingerprint: state.destinationFingerprint,
            },
      backlogEvents: input.backlog?.events ?? 0,
      oldestBacklogAt: input.backlog?.oldestAt ?? null,
      tickIntervalMinutes: input.tickIntervalMinutes,
    }),
    generatedAt: now.toISOString(),
  };
}
