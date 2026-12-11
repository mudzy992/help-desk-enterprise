/*
  W3.43 (`BA-security-audit-webhook-05`): one tick, one owner.

  The tick used to be `loadState()` … work … `saveState()` with nothing between
  the read and the write. BullMQ's job lock is the normal protection, but it is
  a queue guarantee, not a database invariant: a stalled job whose lock expired,
  a manual `queue.add`, or two workers after a partition all produced two ticks
  that read the same cursor and wrote it back - the slower write wins, so a
  counter increment disappears and the cursor can move **backwards**, re-sending
  a whole range or (worse, after a give-up range was quarantined) skipping one.

  The fix is a lease on the state row itself:

  - `acquireLease` is **one** conditional UPDATE
    (`lockOwner IS NULL OR lockUntil < now`), so exactly one caller can win the
    row - no read-then-write window to lose;
  - every write of the tick goes through `commitState`, which requires
    `lockOwner = <my owner>`. A tick that lost its lease (it stalled longer than
    the TTL) cannot write stale numbers: the UPDATE matches nothing and the tick
    reports `conflict` instead of corrupting the state;
  - the counters are committed as SQL increments, not as absolute values, so
    nothing is lost even if a value changed under us;
  - the cursor only ever moves forward (`advanceAuditWebhookCursor`), so no
    combination of ticks can send the same range again or skip one.

  This module holds the pure part: the lease arithmetic, the monotonic cursor
  rule and the delta the delivery commits. The Prisma side is two methods in
  `security-audit-webhook.store.ts`.
*/

import type { AuditWebhookCursor } from './security-audit-webhook.batch';

/** The lease fields of the state row, as the store reads them. */
export type AuditWebhookLeaseState = {
  readonly lockOwner: string | null;
  readonly lockUntil: Date | null;
};

/** A lease is free when nobody holds it, or the holder's TTL has run out. */
export function isAuditWebhookLeaseFree(lease: AuditWebhookLeaseState, now: Date): boolean {
  if (lease.lockOwner === null) return true;
  if (lease.lockUntil === null) return true;
  return lease.lockUntil.getTime() <= now.getTime();
}

export function auditWebhookLeaseUntil(now: Date, ttlMilliseconds: number): Date {
  return new Date(now.getTime() + ttlMilliseconds);
}

/**
 * The whole cursor rule in one function: a tick may move the cursor forward,
 * never back. Returning the newer of the two makes a stalled tick that wakes up
 * late harmless - its stale cursor simply loses.
 */
export function advanceAuditWebhookCursor(
  current: AuditWebhookCursor | null,
  candidate: AuditWebhookCursor | null,
): AuditWebhookCursor | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  if (candidate.createdAt.getTime() > current.createdAt.getTime()) return candidate;
  if (candidate.createdAt.getTime() < current.createdAt.getTime()) return current;
  return candidate.id > current.id ? candidate : current;
}

/**
 * What a tick wants to change. Counters are **increments** (committed as
 * `SET sentTotal = sentTotal + n`), the rest are values; `undefined` means
 * "leave it alone", which is what keeps a busy tick from clearing an error.
 */
export type AuditWebhookStateDelta = {
  readonly cursor?: AuditWebhookCursor | null;
  readonly pendingSince?: Date | null;
  readonly lastSuccessAt?: Date | null;
  readonly lastErrorCode?: string | null;
  /**
   * W3.85 (`BA-security-audit-webhook-10`): the reconciliation facts of this tick.
   * `lastTickAt`/`lastTickOutcome` are the heartbeat, `lastAttempted*` what the
   * attempt reached even when it failed, and the digest fields fold the ids this
   * tick exported onto the chained `rangeDigest`.
   */
  readonly lastTickAt?: Date;
  readonly lastTickOutcome?: string;
  readonly lastAttemptedAt?: Date;
  readonly lastAttemptedReached?: AuditWebhookCursor | null;
  readonly rangeDigest?: string;
  readonly rangeDigestIncrement?: number;
  readonly destinationFingerprint?: string | null;
  readonly sent?: number;
  readonly failed?: number;
  readonly dropped?: number;
  readonly quarantined?: number;
  readonly replayed?: number;
  readonly expired?: number;
};

/** True when the delta would change nothing, so the tick can skip the write. */
export function isEmptyAuditWebhookDelta(delta: AuditWebhookStateDelta): boolean {
  return (
    delta.cursor === undefined &&
    delta.pendingSince === undefined &&
    delta.lastSuccessAt === undefined &&
    delta.lastErrorCode === undefined &&
    !delta.sent &&
    !delta.failed &&
    !delta.dropped &&
    !delta.quarantined &&
    !delta.replayed &&
    !delta.expired &&
    delta.lastTickAt === undefined &&
    delta.lastTickOutcome === undefined &&
    delta.lastAttemptedAt === undefined &&
    delta.lastAttemptedReached === undefined &&
    delta.rangeDigest === undefined &&
    delta.rangeDigestIncrement === undefined &&
    delta.destinationFingerprint === undefined
  );
}
