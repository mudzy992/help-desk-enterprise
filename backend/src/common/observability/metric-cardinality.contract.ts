/**
 * Single source of truth for label values, metric retention and the budgets
 * enforced by `scripts/check-metric-cardinality.mjs`.
 *
 * Keep dimensions finite. Time-bucketed Redis metrics use their TTL plus one
 * partial-minute safety bucket; no request id, entity id, tenant or raw URL is
 * an allowed metric dimension.
 */
export const metricLabelValues = {
  httpMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'HEAD', 'OTHER'],
  httpStatusClasses: ['1xx', '2xx', '3xx', '4xx', '5xx', 'other'],
  websocketEmitRoomKinds: ['staff', 'public', 'user', 'group', 'group-legacy', 'broadcast'],
  websocketRoomSetupFailureKinds: ['user', 'group'],
  loginSecurityEvents: [
    'login-429',
    'login-account-delays',
    'mfa-failures',
    // Paket 5.4.0-d (M5): fail-open HIBP lookup could not complete.
    'hibp-skipped',
    // Paket 5.4.1 (M3): diagnostic outcomes for the sign-in challenge.
    'captcha-failed',
    'captcha-skipped',
    // W2.65 (`BA-security-10`): the step-up ceremony budget was exhausted.
    'step-up-throttled',
    // W2.66 (`BA-security-11`): bulk password-reset failure classes.
    'bulk-reset-failures',
  ],
  assetOperationsEvents: {
    directorySyncOverlap: 'directory_sync_overlap',
    auditWriteFailure: 'audit_write_failure',
  },
} as const;

/** TTLs are kept here so the cardinality check and the writers share one contract. */
export const metricRetentionSeconds = {
  httpCounters: 70 * 60,
  loginSecurityCounters: 2 * 60 * 60,
  assetOperationsCounters: 70 * 60,
  websocketCounters: 70 * 60,
  eventLoopGauge: 3 * 60,
  changeDowntimeDrift: 24 * 60 * 60,
} as const;

export const metricCardinalityBudget = {
  /** Includes the reserved fallback label `__unmatched__`. */
  httpRouteLabels: 768,
  /** Upper bound for the theoretical route × method × status-class HTTP series. */
  httpSeries: 40_000,
  /** Aggregate bound for the time-bucketed Redis metric keys listed in this contract. */
  redisMetricKeys: 2_000,
  unmatchedRouteLabel: '__unmatched__',
  maximumRouteTemplateLength: 256,
} as const;

export type HttpMetricMethod = (typeof metricLabelValues.httpMethods)[number];
export type HttpMetricStatusClass = (typeof metricLabelValues.httpStatusClasses)[number];
export type WebsocketEmitRoomKind =
  (typeof metricLabelValues.websocketEmitRoomKinds)[number];
export type WebsocketRoomSetupFailureKind =
  (typeof metricLabelValues.websocketRoomSetupFailureKinds)[number];
export type LoginSecurityMetricEvent = (typeof metricLabelValues.loginSecurityEvents)[number];
export type AssetOperationsMetricEvent =
  (typeof metricLabelValues.assetOperationsEvents)[keyof typeof metricLabelValues.assetOperationsEvents];

const minuteSeconds = 60;

/**
 * A key whose TTL spans N minutes can coexist with one partially-filled
 * current-minute bucket, so reserve one additional bucket in the budget.
 */
export function retainedMinuteBuckets(ttlSeconds: number): number {
  return Math.ceil(ttlSeconds / minuteSeconds) + 1;
}

export function estimateRedisMetricKeyCardinality(): Readonly<Record<string, number>> {
  const httpBuckets = retainedMinuteBuckets(metricRetentionSeconds.httpCounters);
  const loginBuckets = retainedMinuteBuckets(metricRetentionSeconds.loginSecurityCounters);
  const assetBuckets = retainedMinuteBuckets(metricRetentionSeconds.assetOperationsCounters);
  const websocketBuckets = retainedMinuteBuckets(metricRetentionSeconds.websocketCounters);
  const eventLoopBuckets = retainedMinuteBuckets(metricRetentionSeconds.eventLoopGauge);

  return {
    httpCounters: 2 * httpBuckets,
    loginSecurity: metricLabelValues.loginSecurityEvents.length * loginBuckets,
    assetOperations: Object.keys(metricLabelValues.assetOperationsEvents).length * assetBuckets,
    websocketEmits: metricLabelValues.websocketEmitRoomKinds.length * websocketBuckets,
    websocketHeartbeats: websocketBuckets,
    eventLoopGauge: eventLoopBuckets,
    changeDowntimeDrift: 1,
  };
}

export function totalEstimatedRedisMetricKeys(): number {
  return Object.values(estimateRedisMetricKeyCardinality()).reduce(
    (total, count) => total + count,
    0,
  );
}
