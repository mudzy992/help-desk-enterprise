import { evaluateShadowAcceptance } from './shadow-acceptance-policy';
import type { ConfigShadowCoverage, ConfigShadowDiff } from './config-versioning.types';

/*
 * W3.64 (`BA-config-versioning-12`): the shadow run used to return two counters and
 * stop. "Acceptable" was a feeling. This spec is the definition, as arithmetic.
 */

const runAt = new Date('2026-12-07T09:00:00.000Z');

function diff(overrides: Partial<ConfigShadowDiff> = {}): ConfigShadowDiff {
  return {
    sampleSize: 200,
    routingGroupMismatches: 0,
    slaRuleMismatches: 0,
    ticketsWithMismatch: 0,
    ...overrides,
  };
}

/** W3.91: the sample reached everything the window contained. */
function coverage(overrides: Partial<ConfigShadowCoverage> = {}): ConfigShadowCoverage {
  return {
    windowSize: 400,
    strata: 4,
    coveredStrata: 4,
    ratio: 1,
    dimensions: {
      originUnit: { strata: 2, covered: 2, ratio: 1 },
      service: { strata: 2, covered: 2, ratio: 1 },
      priority: { strata: 4, covered: 4, ratio: 1 },
    },
    ...overrides,
  };
}

function evaluate(
  value: ConfigShadowDiff,
  maxMismatchRatio: number,
  actorUserId: string | null = 'user-1',
  coverageOverrides: Partial<ConfigShadowCoverage> = {},
  minCoverageRatio = 0,
) {
  return evaluateShadowAcceptance({
    diff: value,
    coverage: coverage(coverageOverrides),
    maxMismatchRatio,
    minCoverageRatio,
    runAt,
    actorUserId,
  });
}

describe('evaluateShadowAcceptance (BA-config-versioning-12)', () => {
  it('accepts a run inside the threshold and records the verdict with its policy', () => {
    const evidence = evaluate(
      diff({ routingGroupMismatches: 4, ticketsWithMismatch: 10 }),
      0.1,
    );

    expect(evidence).toEqual({
      sampleSize: 200,
      routingGroupMismatches: 4,
      slaRuleMismatches: 0,
      ticketsWithMismatch: 10,
      mismatchRatio: 0.05,
      maxMismatchRatio: 0.1,
      // W3.91: policy version 2 carries coverage with the verdict.
      policyVersion: 2,
      coverage: coverage(),
      minCoverageRatio: 0,
      accepted: true,
      reason: 'accepted',
      runAt: '2026-12-07T09:00:00.000Z',
      actorUserId: 'user-1',
    });
  });

  it('refuses a run over the threshold and says which ratio it measured', () => {
    const evidence = evaluate(
      diff({ routingGroupMismatches: 60, slaRuleMismatches: 40, ticketsWithMismatch: 60 }),
      0.1,
    );

    expect(evidence.accepted).toBe(false);
    expect(evidence.reason).toBe('mismatch-ratio');
    expect(evidence.mismatchRatio).toBe(0.3);
    expect(evidence.maxMismatchRatio).toBe(0.1);
  });

  it('treats the threshold as inclusive, so the boundary itself passes', () => {
    expect(evaluate(diff({ ticketsWithMismatch: 20 }), 0.1).accepted).toBe(true);
    expect(evaluate(diff({ ticketsWithMismatch: 21 }), 0.1).accepted).toBe(false);
  });

  it('never accepts an empty sample: "nothing sampled" is not "nothing changed"', () => {
    const evidence = evaluate(diff({ sampleSize: 0, ticketsWithMismatch: 0 }), 1);

    expect(evidence.accepted).toBe(false);
    expect(evidence.reason).toBe('no-sample');
    expect(evidence.mismatchRatio).toBe(0);
  });

  it('rounds the stored ratio so a screen does not show float noise', () => {
    const evidence = evaluate(diff({ sampleSize: 3, ticketsWithMismatch: 1 }), 0.5);

    expect(evidence.mismatchRatio).toBe(0.3333);
    expect(evidence.accepted).toBe(true);
  });

  it('records a null actor when the run has no human behind it (CLI, worker)', () => {
    expect(evaluate(diff(), 0.1, null).actorUserId).toBeNull();
  });

  // W3.91 (`BA-config-versioning-18`): a sample that never reached the configuration
  // space cannot testify that nothing changed in it.
  it('refuses a run whose sample did not reach the required share of the window', () => {
    const evidence = evaluate(diff(), 0.1, 'user-1', { strata: 4, coveredStrata: 2, ratio: 0.5 }, 0.75);

    expect(evidence.accepted).toBe(false);
    expect(evidence.reason).toBe('coverage');
    // The numbers that failed travel with the verdict.
    expect(evidence.coverage.ratio).toBe(0.5);
    expect(evidence.minCoverageRatio).toBe(0.75);
    // "Coverage" is not reported as a mismatch: nothing is known about the rest.
    expect(evidence.mismatchRatio).toBe(0);
  });

  it('treats the coverage threshold as inclusive and 0 as "report, do not gate"', () => {
    expect(evaluate(diff(), 0.1, 'user-1', { strata: 4, coveredStrata: 3, ratio: 0.75 }, 0.75).accepted).toBe(true);
    expect(evaluate(diff(), 0.1, 'user-1', { strata: 4, coveredStrata: 3, ratio: 0.75 }, 0.76).accepted).toBe(false);
    const reported = evaluate(diff(), 0.1, 'user-1', { strata: 4, coveredStrata: 1, ratio: 0.25 }, 0);
    expect(reported.accepted).toBe(true);
    expect(reported.coverage.ratio).toBe(0.25);
  });

  it('reports "no sample" before "no coverage" - the stronger statement wins', () => {
    const evidence = evaluate(
      diff({ sampleSize: 0, ticketsWithMismatch: 0 }),
      0.1,
      'user-1',
      { windowSize: 0, strata: 0, coveredStrata: 0, ratio: 0 },
      0.5,
    );
    expect(evidence.reason).toBe('no-sample');
  });
});
