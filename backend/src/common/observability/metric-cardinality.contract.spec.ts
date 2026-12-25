import {
  estimateHealthProbeSeriesCardinality,
  estimateRedisMetricKeyCardinality,
  metricCardinalityBudget,
  metricLabelValues,
  totalEstimatedRedisMetricKeys,
} from './metric-cardinality.contract';

describe('metric cardinality contract', () => {
  it('keeps HTTP route × method × status series below the central ceiling', () => {
    const series =
      metricCardinalityBudget.httpRouteLabels *
      metricLabelValues.httpMethods.length *
      metricLabelValues.httpStatusClasses.length;
    expect(series).toBe(36_864);
    expect(series).toBeLessThanOrEqual(metricCardinalityBudget.httpSeries);
  });

  it('bounds all time-bucketed Redis metric keys using finite dimensions and TTLs', () => {
    expect(estimateRedisMetricKeyCardinality()).toEqual({
      httpCounters: 142,
      loginSecurity: 968,
      assetOperations: 142,
      websocketEmits: 426,
      websocketHeartbeats: 71,
      eventLoopGauge: 4,
      changeDowntimeDrift: 1,
    });
    expect(totalEstimatedRedisMetricKeys()).toBe(1_754);
    expect(totalEstimatedRedisMetricKeys()).toBeLessThanOrEqual(
      metricCardinalityBudget.redisMetricKeys,
    );
  });

  it('keeps process-local health probe metrics below their finite series budget', () => {
    expect(estimateHealthProbeSeriesCardinality()).toBe(512);
    expect(estimateHealthProbeSeriesCardinality()).toBeLessThanOrEqual(
      metricCardinalityBudget.healthProbeSeries,
    );
    expect(metricLabelValues.healthProbeDurationBucketsMs).toEqual(
      [...metricLabelValues.healthProbeDurationBucketsMs].sort((a, b) => a - b),
    );
    expect(new Set(metricLabelValues.healthProbeDurationBucketsMs).size).toBe(
      metricLabelValues.healthProbeDurationBucketsMs.length,
    );
  });

  it('declares finite unique event and label dimensions', () => {
    const dimensions = [
      metricLabelValues.httpMethods,
      metricLabelValues.httpStatusClasses,
      metricLabelValues.healthProbeNames,
      metricLabelValues.healthProbeOutcomes,
      metricLabelValues.healthProbeErrorCategories,
      metricLabelValues.healthProbeCacheNames,
      metricLabelValues.healthProbeCacheEvents,
      metricLabelValues.healthProbeReadinessStatuses,
      metricLabelValues.healthProbeLifecycleStates,
      metricLabelValues.healthProbeReadinessReasons,
      metricLabelValues.websocketEmitRoomKinds,
      metricLabelValues.websocketRoomSetupFailureKinds,
      metricLabelValues.loginSecurityEvents,
      Object.values(metricLabelValues.assetOperationsEvents),
    ];
    for (const values of dimensions) {
      expect(new Set(values).size).toBe(values.length);
      expect(values.every((value) => value.length > 0 && value.length <= 64)).toBe(true);
    }
  });
});
