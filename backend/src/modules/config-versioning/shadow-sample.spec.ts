import {
  measureShadowCoverage,
  selectStratifiedShadowSample,
  shadowStratumKey,
} from './shadow-sample';
import type { ShadowTicketSample } from './config-versioning.types';

/**
 * W3.91 (`BA-config-versioning-18`): the sample used to be "the newest 200 tickets",
 * which is a sample of *time*, not of *configuration*. These tests pin the two things
 * that changed: a scarce combination keeps its place, and what was covered is counted.
 */
const ticket = (
  originUnitId: string,
  serviceId: string,
  priority: ShadowTicketSample['priority'] = 'MEDIUM',
): ShadowTicketSample => ({ originUnitId, serviceId, priority });

const repeat = (count: number, sample: ShadowTicketSample): ShadowTicketSample[] =>
  Array.from({ length: count }, () => ({ ...sample }));

describe('shadow sample stratification (W3.91)', () => {
  it('keeps a stratum that never appears twice in the window', () => {
    // The busy combination is the whole newest 300 rows; the scarce one is the oldest.
    const window = [
      ...repeat(300, ticket('ou-root', 'service-vpn', 'HIGH')),
      ticket('ou-branch', 'service-vpn', 'LOW'),
    ];

    const sample = selectStratifiedShadowSample(window, 200);

    expect(sample).toHaveLength(200);
    expect(sample).toContainEqual(ticket('ou-branch', 'service-vpn', 'LOW'));
    // ...and the busy stratum still fills the rest instead of being starved.
    expect(sample.filter((entry) => entry.originUnitId === 'ou-root')).toHaveLength(199);
  });

  it('round-robins across strata, newest first inside each of them', () => {
    const window = [
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-b', 'service-2', 'LOW'),
    ];

    const sample = selectStratifiedShadowSample(window, 3);

    expect(sample).toEqual([
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-b', 'service-2', 'LOW'),
      ticket('ou-a', 'service-1', 'HIGH'),
    ]);
  });

  it('is deterministic: the same window yields the same sample', () => {
    const window = [
      ...repeat(50, ticket('ou-a', 'service-1', 'HIGH')),
      ...repeat(50, ticket('ou-b', 'service-2', 'LOW')),
      ...repeat(50, ticket('ou-c', 'service-3', 'MEDIUM')),
    ];
    expect(selectStratifiedShadowSample(window, 30)).toEqual(
      selectStratifiedShadowSample(window, 30),
    );
  });

  it('treats every combination of the three inputs as its own stratum', () => {
    expect(shadowStratumKey(ticket('ou-a', 'service-1', 'HIGH'))).not.toBe(
      shadowStratumKey(ticket('ou-a', 'service-1', 'LOW')),
    );
    expect(shadowStratumKey(ticket('ou-a', 'service-1', 'HIGH'))).not.toBe(
      shadowStratumKey(ticket('ou-b', 'service-1', 'HIGH')),
    );
    expect(shadowStratumKey(ticket('ou-a', 'service-1', 'HIGH'))).not.toBe(
      shadowStratumKey(ticket('ou-a', 'service-2', 'HIGH')),
    );
  });

  it('returns the whole window when it is smaller than the requested sample', () => {
    const window = [ticket('ou-a', 'service-1'), ticket('ou-b', 'service-2')];
    expect(selectStratifiedShadowSample(window, 200)).toEqual(window);
    expect(selectStratifiedShadowSample([], 200)).toEqual([]);
    expect(selectStratifiedShadowSample(window, 0)).toEqual([]);
  });
});

describe('shadow sample coverage (W3.91)', () => {
  it('measures the combination coverage and the per-dimension coverage', () => {
    const window = [
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-a', 'service-2', 'HIGH'),
      ticket('ou-b', 'service-1', 'LOW'),
      ticket('ou-b', 'service-2', 'LOW'),
    ];
    // The sample reached both origin units and both priorities, but only one service.
    const sample = [
      ticket('ou-a', 'service-1', 'HIGH'),
      ticket('ou-b', 'service-1', 'LOW'),
    ];

    const coverage = measureShadowCoverage(window, sample);

    expect(coverage.windowSize).toBe(4);
    expect(coverage.strata).toBe(4);
    expect(coverage.coveredStrata).toBe(2);
    expect(coverage.ratio).toBe(0.5);
    expect(coverage.dimensions.originUnit).toEqual({ strata: 2, covered: 2, ratio: 1 });
    expect(coverage.dimensions.priority).toEqual({ strata: 2, covered: 2, ratio: 1 });
    // "services: 1/2" is the sentence that explains the 0.5 above.
    expect(coverage.dimensions.service).toEqual({ strata: 2, covered: 1, ratio: 0.5 });
  });

  it('reports an empty window as zero coverage, not as full coverage', () => {
    const coverage = measureShadowCoverage([], []);
    expect(coverage).toMatchObject({ windowSize: 0, strata: 0, coveredStrata: 0, ratio: 0 });
    expect(coverage.dimensions.service).toEqual({ strata: 0, covered: 0, ratio: 0 });
  });

  it('reports full coverage when the sample is the window', () => {
    const window = [ticket('ou-a', 'service-1', 'HIGH'), ticket('ou-b', 'service-2', 'LOW')];
    const coverage = measureShadowCoverage(window, selectStratifiedShadowSample(window, 200));
    expect(coverage.ratio).toBe(1);
    expect(coverage.coveredStrata).toBe(coverage.strata);
  });

  it('never counts a value as covered when the window does not contain it', () => {
    const window = [ticket('ou-a', 'service-1', 'HIGH')];
    // A sample is always drawn from the window, so this only guards the arithmetic.
    const coverage = measureShadowCoverage(window, [ticket('ou-z', 'service-9', 'LOW')]);
    expect(coverage.coveredStrata).toBe(0);
    expect(coverage.ratio).toBe(0);
    expect(coverage.dimensions.originUnit).toEqual({ strata: 1, covered: 0, ratio: 0 });
  });

  it('rounds ratios to four decimals so a stored number is readable', () => {
    const window = [
      ticket('ou-a', 'service-1'),
      ticket('ou-b', 'service-2'),
      ticket('ou-c', 'service-3'),
    ];
    const coverage = measureShadowCoverage(window, [ticket('ou-a', 'service-1')]);
    expect(coverage.ratio).toBe(0.3333);
  });
});
