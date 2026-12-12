/*
  W3.85 (`BA-security-audit-webhook-10`): "ok" was not a reconciliation answer.

  The status card could say `state: ok`, `sentTotal: 4312`, `lastSuccessAt: ...`
  and still leave the only question an operator actually has unanswered: **up to
  which event is the receiver complete, and is the worker still moving?** Answering
  it used to mean opening the database, reading the cursor and counting the rows
  behind it — with the address and the secret in reach.

  This module is the reusable part of the answer: a fingerprint instead of an
  address, a chained digest over what was exported, and one function that turns
  the stored facts plus two cheap counts into a reconciliation block. It imports
  nothing but `node:crypto`, so the rules are testable on their own.

  What it deliberately does **not** carry: the URL, the secret, an event payload or
  any audit content. Ids and timestamps of the cursor are internal audit identities
  (the same pair the read model already uses), not content.
*/

import { createHash } from 'node:crypto';

/** Length of the destination fingerprint. 16 hex chars: enough to compare, too short to brute-force a URL. */
const fingerprintLength = 16;

/**
 * A stable, non-reversible fingerprint of the destination.
 *
 * The status must let an operator prove that the receiver the cursor was built
 * against is still the receiver being written to. The fingerprint does that without
 * storing the address: re-pointing the export changes it, and a receiver's own log
 * of the same address produces the same value when the operator asks for it.
 *
 * A blank URL is `null` — a switched-off export has no destination, and inventing
 * `sha256('')` would look like a real one.
 */
export function destinationFingerprint(url: string | null | undefined): string | null {
  const trimmed = (url ?? '').trim();
  if (trimmed === '') return null;
  return createHash('sha256').update(trimmed).digest('hex').slice(0, fingerprintLength);
}

/**
 * The coverage digest: `sha256(previous : eventId : eventId : …)`, hex.
 *
 * Chained, so it commits to the **order and the set** of exported ids, not just to
 * the last one: a receiver that received the same events in the same order can
 * compute the same value, while a skipped event changes every digest after it. The
 * cursor alone could not do that — it says where the export stopped, not what it
 * passed.
 */
export function foldCoverageDigest(
  previous: string | null,
  eventIds: readonly string[],
): string | null {
  if (eventIds.length === 0) return previous;
  const hash = createHash('sha256');
  hash.update(previous ?? 'genesis');
  for (const id of eventIds) {
    hash.update(':');
    hash.update(id);
  }
  return hash.digest('hex');
}

export type SecurityAuditWebhookCursorIdentity = {
  readonly createdAt: string;
  readonly id: string;
};

export type SecurityAuditWebhookReconciliation = {
  /** The event the export is complete up to (the cursor). `null` = nothing exported yet. */
  readonly deliveredThrough: SecurityAuditWebhookCursorIdentity | null;
  readonly backlog: {
    /** Exportable events behind the cursor at read time. */
    readonly events: number;
    /** When the oldest of them was written, ISO. `null` when the backlog is empty. */
    readonly oldestAt: string | null;
    /** How long the oldest one has been waiting. */
    readonly lagMinutes: number | null;
  };
  readonly heartbeat: {
    /** Last tick that reached the state row, ISO. */
    readonly at: string | null;
    readonly ageMinutes: number | null;
    /** True when the last tick is older than the staleness bound, or there was none. */
    readonly stale: boolean;
    /** `delivered` | `idle` | `failed` | `busy` | `conflict` — a word, never a body. */
    readonly outcome: string | null;
  };
  readonly lastAttempt: {
    readonly at: string | null;
    /** How far the last attempt got, even when it failed. */
    readonly reached: SecurityAuditWebhookCursorIdentity | null;
  };
  readonly coverage: {
    /** Chained digest over the exported ids; `null` before the first delivery. */
    readonly digest: string | null;
    /** Decimal string, for the same reason as every other cumulative counter (W3.86). */
    readonly events: string;
  };
  readonly destination: {
    /** Fingerprint of the destination the cursor was built against; never the address. */
    readonly fingerprint: string | null;
  };
};

export type AuditWebhookReconciliationRow = {
  readonly cursor: { readonly createdAt: Date; readonly id: string } | null;
  readonly lastTickAt?: Date | null;
  readonly lastTickOutcome?: string | null;
  readonly lastAttemptedAt?: Date | null;
  readonly lastAttemptedCreatedAt?: Date | null;
  readonly lastAttemptedId?: string | null;
  readonly rangeDigest?: string | null;
  readonly rangeDigestEvents?: bigint;
  readonly destinationFingerprint?: string | null;
};

const minuteMs = 60_000;

/**
 * Whether "the last tick" is old enough to be a problem.
 *
 * The tick runs on a schedule; three intervals without one means the worker is not
 * running (or keeps dying before it can write). A stale heartbeat is reported next
 * to `state: ok`, because both facts are true and the pair is the point: the export
 * *was* healthy, and nobody is delivering now.
 */
export function heartbeatStaleness(input: {
  readonly now: Date;
  readonly lastTickAt: Date | null;
  readonly intervalMinutes: number;
  readonly staleAfterIntervals?: number;
}): { readonly ageMinutes: number | null; readonly stale: boolean } {
  const intervals = Math.max(1, input.staleAfterIntervals ?? 3);
  if (input.lastTickAt === null) return { ageMinutes: null, stale: true };
  const ageMinutes = Math.max(
    0,
    Math.floor((input.now.getTime() - input.lastTickAt.getTime()) / minuteMs),
  );
  return { ageMinutes, stale: ageMinutes >= input.intervalMinutes * intervals };
}

/** The reconciliation block of the status, from the stored row plus two counts. */
export function buildAuditWebhookReconciliation(input: {
  readonly now: Date;
  readonly state: AuditWebhookReconciliationRow | null;
  /** Exportable events behind the cursor. */
  readonly backlogEvents?: number;
  /** When the oldest exportable event behind the cursor was written. */
  readonly oldestBacklogAt?: Date | null;
  /** The scheduler interval, so "stale" means "three ticks late". */
  readonly tickIntervalMinutes?: number;
}): SecurityAuditWebhookReconciliation {
  const { now, state } = input;
  const identity = (
    createdAt: Date | null | undefined,
    id: string | null | undefined,
  ): SecurityAuditWebhookCursorIdentity | null =>
    createdAt === undefined || createdAt === null || id === undefined || id === null
      ? null
      : { createdAt: createdAt.toISOString(), id };

  const backlogEvents = Math.max(0, Math.trunc(input.backlogEvents ?? 0));
  const oldestBacklogAt = backlogEvents === 0 ? null : (input.oldestBacklogAt ?? null);
  const heartbeat = heartbeatStaleness({
    now,
    lastTickAt: state?.lastTickAt ?? null,
    intervalMinutes: Math.max(1, input.tickIntervalMinutes ?? 5),
  });

  return {
    deliveredThrough: identity(state?.cursor?.createdAt, state?.cursor?.id),
    backlog: {
      events: backlogEvents,
      oldestAt: oldestBacklogAt === null ? null : oldestBacklogAt.toISOString(),
      lagMinutes:
        oldestBacklogAt === null
          ? null
          : Math.max(
              0,
              Math.floor((now.getTime() - oldestBacklogAt.getTime()) / minuteMs),
            ),
    },
    heartbeat: {
      at: state?.lastTickAt ? state.lastTickAt.toISOString() : null,
      ageMinutes: heartbeat.ageMinutes,
      stale: heartbeat.stale,
      outcome: state?.lastTickOutcome ?? null,
    },
    lastAttempt: {
      at: state?.lastAttemptedAt ? state.lastAttemptedAt.toISOString() : null,
      reached: identity(state?.lastAttemptedCreatedAt, state?.lastAttemptedId),
    },
    coverage: {
      digest: state?.rangeDigest ?? null,
      // W3.86: BIGINT in, decimal string out; never `Number()` on a total.
      events: String(state?.rangeDigestEvents ?? 0n),
    },
    destination: {
      fingerprint: state?.destinationFingerprint ?? null,
    },
  };
}
