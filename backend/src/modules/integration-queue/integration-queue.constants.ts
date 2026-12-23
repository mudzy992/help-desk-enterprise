import {
  IntegrationJobStatus,
  IntegrationJobType,
} from '../../generated/prisma/enums';
import { workerHeartbeatIntervalMilliseconds } from './worker-heartbeat.constants';

export { workerHeartbeatIntervalMilliseconds } from './worker-heartbeat.constants';

export const integrationQueueName = 'integration';

/** Bounded periodic recovery for durable IntegrationJob rows not confirmed in BullMQ. */
export const integrationQueueDispatchReconcileIntervalMilliseconds = 15_000;
export const integrationQueueDispatchReconcileBatchSize = 100;
/** A timed-out claim has an unknown provider outcome, not permission to replay. */
export const integrationJobProcessingLeaseDurationMilliseconds = 5 * 60 * 1_000;
export const integrationJobProcessingOutcomeUnknown = 'PROCESSING_LEASE_EXPIRED_OUTCOME_UNKNOWN';
export const integrationJobProviderOutcomeUnknown = 'PROVIDER_DELIVERY_OUTCOME_UNKNOWN';
/** At most one bounded DLQ batch per maintenance sweep. */
export const integrationJobDlqRetentionBatchSize = 100;
export const terminalJobPayloadRedactedMarker = 'INTEGRATION_JOB_PAYLOAD_REDACTED_V1';

/** Fixed-size, stable cursor pages for the Admin → Operations queue table. */
export const integrationQueueAdminPageSize = 50;

export const edgeEventRedisChannel = 'integration-queue:edge-event';

export const workerHeartbeatRedisKey = 'integration-queue:worker-heartbeat';
export const workerHeartbeatStaleThresholdMilliseconds =
  workerHeartbeatIntervalMilliseconds * 2;
/**
 * The key MUST outlive the largest configured ops staleness threshold (900 s;
 * default 120 s), otherwise a dead worker leaves *no* value instead of an *old*
 * one — and "no value" is exactly what an evicted key, a cold start and a failed
 * read also look like.
 *
 * Incident 2026-10-16: the TTL was 90 s, so `worker.down` could only ever fire
 * on a missing key. A freshly installed stack therefore paged CRITICAL
 * "Worker ne radi" while the worker was healthy. With an hour of TTL the
 * watchdog sees the last timestamp and can tell the two cases apart.
 */
export const workerHeartbeatTimeToLiveSeconds = 3_600;

export const integrationQueueTypeTokens = {
  email: 'email',
  edge: 'edge',
  teams: 'teams',
} as const;

export const integrationQueueAdminStatuses: readonly IntegrationJobStatus[] = [
  IntegrationJobStatus.PENDING,
  IntegrationJobStatus.PROCESSING,
  IntegrationJobStatus.COMPLETED,
  IntegrationJobStatus.PUBLISHED_BEST_EFFORT,
  IntegrationJobStatus.SKIPPED,
  IntegrationJobStatus.FAILED,
  IntegrationJobStatus.DLQ,
];

export const integrationQueueJobTypes = IntegrationJobType;
export const integrationQueueJobStatuses = IntegrationJobStatus;
