/*
  W2.66 (`BA-security-11`): the security module swallowed two kinds of trouble
  into a free-text `logger.warn` — the bulk reset's per-account failures and a
  degraded privileged audit on a rate-limit change. Neither line carried an
  operation identifier, a failure class or a backlog, so an operator could not
  correlate a warning with the durable row it described, could not alarm on the
  rate of failures, and could not tell a recovered blip from an incident.

  Everything here is a **non-PII** payload: identifiers of durable rows
  (`runId`, `targetId`), a failure class from a closed set, counters, and the
  outcome of the audit write. No email, no display name, no credential material —
  a log line is cheaper to spread than a database.
*/

/** Closed set: an alarm rule can switch on the class without parsing prose. */
export const securityFailureClasses = [
  /** The block transaction rolled back; the target is retried with backoff. */
  'block-failed',
  /** The block ran out of attempts and became a dead letter. */
  'block-exhausted',
  /** The Redis accelerator (revocation cutoff) failed; the durable block stands. */
  'accelerator-failed',
  /** The accelerator stopped retrying; the durable block still stands. */
  'accelerator-exhausted',
  /** The principal-context cache could not be invalidated after a committed block. */
  'cache-invalidation-failed',
  /** The privileged audit trail answered "pending" — a durable intent holds it. */
  'audit-pending',
  /** The privileged audit trail answered "unavailable" and recorded nothing. */
  'audit-unavailable',
] as const;

export type SecurityFailureClass = (typeof securityFailureClasses)[number];

export type SecurityEventField = string | number | boolean | null;

/**
 * One structured event. The output is a JSON string on purpose: the log shipper
 * of this repository keeps the message verbatim, and a parseable message is what
 * turns a warning into a metric without a second logging pipeline.
 */
export function securityEvent(
  event: string,
  fields: Readonly<Record<string, SecurityEventField>>,
): string {
  return JSON.stringify({ event, ...fields });
}

/**
 * Bulk reset failure: the durable row that failed, the class, how many attempts
 * it has had, and the backlog the run is carrying. `backlog` is the number of
 * targets the run has not finished yet — the number an alarm threshold should
 * watch, because a rising backlog with a flat failure rate means the run is
 * stuck rather than failing. `-1` means the count itself could not be read
 * (diagnostics must never throw).
 */
export function bulkResetFailureEvent(input: {
  readonly failure: SecurityFailureClass;
  readonly runId: string;
  readonly targetId: string;
  readonly attempt: number;
  readonly terminal: boolean;
  readonly backlog: number;
}): string {
  return securityEvent('bulk-password-reset.target-failure', {
    failure: input.failure,
    runId: input.runId,
    targetId: input.targetId,
    attempt: input.attempt,
    terminal: input.terminal,
    backlog: input.backlog,
  });
}

/**
 * A privileged audit that did not land. The action names what the operator was
 * doing when the trail degraded, so the alert can say "rate limits changed while
 * the audit trail was down" instead of "audit warning".
 */
export function privilegedAuditEvent(input: {
  readonly action: string;
  readonly actorUserId: string | null;
  readonly outcome: 'pending' | 'unavailable';
}): string {
  return securityEvent('privileged-audit.degraded', {
    action: input.action,
    actorUserId: input.actorUserId,
    failure: input.outcome === 'pending' ? 'audit-pending' : 'audit-unavailable',
    durable: input.outcome === 'pending',
  });
}
