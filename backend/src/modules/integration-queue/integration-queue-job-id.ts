import { IntegrationJobStatus } from '../../generated/prisma/enums';

/**
 * W2.58b — BullMQ job ids for the durable `IntegrationJob` ledger.
 *
 * BullMQ validates a custom job id when the job is added: a `:` is refused
 * outright (`Custom Id cannot contain :`), and an all-digit id is refused too.
 * Both retry paths used `${id}:${attempts}` — the failure handler that schedules
 * the next attempt and the reconciler that repairs a lost enqueue — so every
 * retry of a FAILED job threw before reaching Redis. The ledger row stayed
 * FAILED, the reconciler offered it again on the next sweep, and the only trace
 * was a warning per row per sweep.
 *
 * The scheme is therefore a dash, and the attempt number stays in the id so one
 * logical attempt keeps a stable id (a lost `add` acknowledgement is safe to
 * replay) while the next attempt gets a fresh one.
 */
export const integrationQueueAttemptSeparator = '-r';

/** A PENDING row is dispatched under its own id: the ledger is the identity. */
export function pendingIntegrationQueueJobId(id: string): string {
  return id;
}

/** A FAILED row is re-dispatched under a per-attempt id. */
export function failedIntegrationQueueJobId(id: string, attempts: number): string {
  return `${id}${integrationQueueAttemptSeparator}${attempts}`;
}

export function integrationQueueJobIdFor(input: {
  readonly id: string;
  readonly attempts: number;
  readonly status: IntegrationJobStatus;
}): string {
  return input.status === IntegrationJobStatus.FAILED
    ? failedIntegrationQueueJobId(input.id, input.attempts)
    : pendingIntegrationQueueJobId(input.id);
}

/**
 * The rule BullMQ applies to a custom id. Kept here so a test can assert the
 * generator against it instead of hard-coding one example id.
 */
export function isAcceptedByBullMqAsJobId(jobId: string): boolean {
  return jobId.length > 0 && !jobId.includes(':') && !/^\d+$/u.test(jobId);
}
