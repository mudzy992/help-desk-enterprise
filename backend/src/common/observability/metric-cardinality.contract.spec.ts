import {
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

  it('declares finite unique event and label dimensions', () => {
    const dimensions = [
      metricLabelValues.httpMethods,
      metricLabelValues.httpStatusClasses,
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
