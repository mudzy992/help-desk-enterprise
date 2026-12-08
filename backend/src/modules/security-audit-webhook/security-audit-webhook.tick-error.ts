/*
  W3.44 (`BA-security-audit-webhook-06`): the processor used to catch every
  exception, log it and resolve. The worker stayed up, but so did the illusion:
  BullMQ never marked the job failed, so `attempts`/backoff/failed retention were
  bypassed, and nothing durable said the export had stopped running. A settings
  read or a database outage could go on for days with the status card showing
  `ok` and only a log line to find.

  Three things change, and this module is the vocabulary they share:

  - the error is **classified** into a stable code, so the log, the state row and
    the test all name the same failure;
  - the code is written to the state row (as `lastErrorCode`, with `failedTotal`
    incremented and `pendingSince` set) **while the lease is still held**, so the
    status card and the existing stalled alarm see an infrastructure failure
    exactly like a failed delivery;
  - the error is **re-thrown**, so BullMQ marks the job failed, applies the
    retry schedule and keeps it in the failed set an operator can inspect.

  When the failure is the database itself, the durable write is impossible - the
  export cannot tell anyone anything from inside a broken database. That case
  keeps the `TICK_STATE_DB_ERROR` code in the log and the job's failed state, and
  it is the ops-health database probe - a signal that runs from a working
  connection - that raises the alarm. Two alarms, two causes, no silent gap.
*/

export const securityAuditWebhookTickErrorCodes = {
  /** The state row / audit tables could not be read or written. */
  stateDatabase: 'TICK_STATE_DB_ERROR',
  /** The export settings could not be read. */
  settings: 'TICK_SETTINGS_ERROR',
  /** Anything else - a bug, not an outage; still a failed job, not a log line. */
  unexpected: 'TICK_UNEXPECTED',
} as const;

export type SecurityAuditWebhookTickErrorCode =
  (typeof securityAuditWebhookTickErrorCodes)[keyof typeof securityAuditWebhookTickErrorCodes];

/** A tick failure with the code the log, the state row and the tests share. */
export class SecurityAuditWebhookTickError extends Error {
  constructor(
    readonly code: SecurityAuditWebhookTickErrorCode,
    readonly cause?: unknown,
  ) {
    super(code);
    this.name = 'SecurityAuditWebhookTickError';
  }
}

function looksLikePrismaError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown };
  if (typeof candidate.name === 'string' && candidate.name.startsWith('Prisma')) return true;
  // P1xxx is "cannot reach the database", P2xxx a query failure - both mean the
  // state store, not the export logic.
  return typeof candidate.code === 'string' && /^P\d{4}$/u.test(candidate.code);
}

export function classifySecurityAuditWebhookTickError(
  error: unknown,
): SecurityAuditWebhookTickErrorCode {
  if (error instanceof SecurityAuditWebhookTickError) return error.code;
  if (looksLikePrismaError(error)) return securityAuditWebhookTickErrorCodes.stateDatabase;
  return securityAuditWebhookTickErrorCodes.unexpected;
}

export function asSecurityAuditWebhookTickError(error: unknown): SecurityAuditWebhookTickError {
  if (error instanceof SecurityAuditWebhookTickError) return error;
  return new SecurityAuditWebhookTickError(classifySecurityAuditWebhookTickError(error), error);
}
