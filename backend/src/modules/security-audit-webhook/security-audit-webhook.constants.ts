/**
 * Paket 5.4.2 (stavka 3): signed webhook export of the auth and security audit
 * rows. The worker reads the tamper-evident audit log in order, posts batches
 * and keeps a cursor, so a restart or a slow endpoint never loses or repeats a
 * row (a repeat is possible only if the endpoint accepted a batch but the
 * cursor write failed - the receiver dedupes on `event.id`).
 */
export const securityAuditWebhookQueueName = 'security-audit-webhook';
export const securityAuditWebhookSchedulerId = 'security-audit-webhook-tick';
export const securityAuditWebhookJobName = 'security-audit-webhook-tick';
/** A tick every minute: a failing endpoint is retried at this fixed cadence. */
export const securityAuditWebhookIntervalMs = 60_000;

/** Only these audit action prefixes are exported (the security journal's classes). */
export const securityAuditWebhookActionPrefixes = ['auth.', 'security.'] as const;

export const securityAuditWebhookBatchSize = 100;
/** Caps the work of one tick; a backlog is drained over several ticks. */
export const securityAuditWebhookMaxBatchesPerTick = 10;
/**
 * The **floor** of the settle window, not the whole rule. W3.42
 * (`BA-security-audit-webhook-04`): a transaction that is still open can commit
 * a row older than `now - settle` (`createdAt` is its start), so the effective
 * bound is `min(now - settle, oldest open transaction start)` — see
 * `security-audit-webhook.settle.ts`. This value still covers clock skew and the
 * case where no transaction is open at all.
 */
export const securityAuditWebhookSettleMilliseconds = 10_000;
/**
 * W3.22 (`BA-security-audit-webhook-01`): a failure streak longer than this stops
 * blocking the export - the pending range is **quarantined**, not dropped. The
 * cursor moves past it so new events still flow, and the range stays replayable.
 */
export const securityAuditWebhookGiveUpMilliseconds = 24 * 60 * 60 * 1000;
/** How long a quarantined range stays replayable before it is terminally expired. */
export const securityAuditWebhookQuarantineRetentionMilliseconds = 30 * 24 * 60 * 60 * 1000;
/** Bounds the replay work of one tick; a backlog drains over several ticks. */
export const securityAuditWebhookMaxReplayRangesPerTick = 2;
/**
 * W3.43 (`BA-security-audit-webhook-05`): how long a tick owns the state row.
 * Generous on purpose - one tick is at most `maxBatchesPerTick` posts of the
 * 5 s timeout plus two replay ranges, so ten minutes means the lease only ever
 * expires when the process itself is gone (crash, deploy, network partition),
 * which is exactly when the next tick must be allowed to take over.
 */
export const securityAuditWebhookLeaseMilliseconds = 10 * 60_000;
/** A failure streak that lasted past the give-up window (W3.22). */
export const securityAuditWebhookQuarantineReason = 'GIVE_UP';
/**
 * W3.46 (`BA-security-audit-webhook-08`): a single event that may not leave the
 * system (too large, too deep, not serializable, or an action without a
 * registered schema). It is quarantined as a one-row range, so the reason and the
 * event id are visible and the range itself is replayable once the cause is
 * fixed.
 */
export const securityAuditWebhookPayloadQuarantineReason = 'PAYLOAD_REJECTED';
export const securityAuditWebhookTimeoutMilliseconds = 5_000;
export const securityAuditWebhookSchemaVersion = 1;
/** The one state row the export keeps (`SecurityAuditWebhookState.id`). */
export const securityAuditWebhookStateId = 'default';

export const securityAuditWebhookHeaders = {
  timestamp: 'x-helpdesk-timestamp',
  signature: 'x-helpdesk-signature',
  /**
   * W3.45 (`BA-security-audit-webhook-07`): which key signed this batch. The
   * receiver derives the same id from each secret it holds (`sha256(secret)`
   * truncated) and verifies with the one that matches, so a rotation needs no
   * coordination beyond both sides having both keys for a while.
   */
  keyId: 'x-helpdesk-key-id',
} as const;
