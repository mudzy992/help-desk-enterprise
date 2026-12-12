import { configVersioningErrorCodes } from './config-versioning.constants';
import { assertShadowEvidenceAccepted } from './assert-shadow-evidence-accepted';
import type {
  ConfigShadowEvidence,
  ConfigVersioningConfiguration,
} from './config-versioning.types';

/*
 * W3.64 (`BA-config-versioning-12`): "acceptance threshold koji blokira activation".
 * These are the four cases that sentence has: not enforced, not measured, over the
 * threshold, accepted.
 */

function configuration(
  overrides: Partial<ConfigVersioningConfiguration> = {},
): ConfigVersioningConfiguration {
  return {
    enabled: true,
    allowRollback: true,
    validationEnabled: true,
    blockActivationOnError: true,
    shadowModeEnabled: true,
    shadowRequireAcceptedRun: true,
    shadowMaxMismatchRatio: 0.1,
    shadowMinCoverageRatio: 0,
    scopes: ['settings'],
    ...overrides,
  };
}

function evidence(overrides: Partial<ConfigShadowEvidence> = {}): ConfigShadowEvidence {
  return {
    sampleSize: 200,
    routingGroupMismatches: 0,
    slaRuleMismatches: 0,
    ticketsWithMismatch: 4,
    mismatchRatio: 0.02,
    maxMismatchRatio: 0.1,
    policyVersion: 2,
    coverage: {
      windowSize: 200,
      strata: 1,
      coveredStrata: 1,
      ratio: 1,
      dimensions: {
        originUnit: { strata: 1, covered: 1, ratio: 1 },
        service: { strata: 1, covered: 1, ratio: 1 },
        priority: { strata: 1, covered: 1, ratio: 1 },
      },
    },
    minCoverageRatio: 0,
    accepted: true,
    reason: 'accepted',
    runAt: '2026-12-07T09:00:00.000Z',
    actorUserId: 'user-1',
    ...overrides,
  };
}

function capture(fn: () => void): { code?: string; context?: Record<string, unknown> } {
  try {
    fn();
    return {};
  } catch (error) {
    const failure = error as { code?: string; context?: Record<string, unknown> };
    return { code: failure.code, context: failure.context };
  }
}

describe('assertShadowEvidenceAccepted (BA-config-versioning-12)', () => {
  it('does not interfere while shadow mode is advice rather than a gate', () => {
    expect(
      capture(() =>
        assertShadowEvidenceAccepted({ version: 7, shadowResult: null }, configuration({ shadowRequireAcceptedRun: false })),
      ),
    ).toEqual({});
    // A mode that is switched off cannot enforce a run it would not produce either.
    expect(
      capture(() =>
        assertShadowEvidenceAccepted({ version: 7, shadowResult: null }, configuration({ shadowModeEnabled: false })),
      ),
    ).toEqual({});
  });

  it('refuses an activation whose version was never shadowed', () => {
    const failure = capture(() =>
      assertShadowEvidenceAccepted({ version: 7, shadowResult: null }, configuration()),
    );

    expect(failure.code).toBe(configVersioningErrorCodes.shadowThresholdNotMet);
    expect(failure.context).toMatchObject({ reason: 'no-run', version: 7, maxMismatchRatio: 0.1 });
  });

  it('refuses an activation whose shadow run was over the threshold, naming the numbers', () => {
    const failure = capture(() =>
      assertShadowEvidenceAccepted(
        {
          version: 8,
          shadowResult: evidence({ accepted: false, reason: 'mismatch-ratio', mismatchRatio: 0.3, ticketsWithMismatch: 60 }),
        },
        configuration(),
      ),
    );

    expect(failure.code).toBe(configVersioningErrorCodes.shadowThresholdNotMet);
    expect(failure.context).toMatchObject({
      reason: 'mismatch-ratio',
      version: 8,
      sampleSize: 200,
      ticketsWithMismatch: 60,
      mismatchRatio: 0.3,
      maxMismatchRatio: 0.1,
    });
  });

  // W3.91 (`BA-config-versioning-18`): with a coverage threshold on, "unknown
  // coverage" is not a pass - a run recorded before stratification cannot testify
  // that it reached configurations it never selected.
  it('refuses a run without coverage when the operator asked for coverage', () => {
    const failure = capture(() =>
      assertShadowEvidenceAccepted(
        { version: 11, shadowResult: { ...evidence(), coverage: undefined } },
        configuration({ shadowMinCoverageRatio: 0.5 }),
      ),
    );

    expect(failure.code).toBe(configVersioningErrorCodes.shadowThresholdNotMet);
    expect(failure.context).toMatchObject({
      reason: 'coverage',
      version: 11,
      coverageRatio: null,
      minCoverageRatio: 0.5,
    });
  });

  it('refuses a run that covered too little of the window', () => {
    const failure = capture(() =>
      assertShadowEvidenceAccepted(
        {
          version: 12,
          shadowResult: evidence({
            coverage: {
              windowSize: 400,
              strata: 10,
              coveredStrata: 3,
              ratio: 0.3,
              dimensions: {
                originUnit: { strata: 1, covered: 1, ratio: 1 },
                service: { strata: 10, covered: 3, ratio: 0.3 },
                priority: { strata: 4, covered: 4, ratio: 1 },
              },
            },
          }),
        },
        configuration({ shadowMinCoverageRatio: 0.5 }),
      ),
    );

    expect(failure.context).toMatchObject({ reason: 'coverage', coverageRatio: 0.3, minCoverageRatio: 0.5 });
  });

  it('does not ask for coverage while the threshold is zero', () => {
    expect(
      capture(() =>
        assertShadowEvidenceAccepted(
          { version: 13, shadowResult: { ...evidence(), coverage: undefined } },
          configuration({ shadowMinCoverageRatio: 0 }),
        ),
      ),
    ).toEqual({});
  });

  it('lets an accepted run through', () => {
    expect(
      capture(() =>
        assertShadowEvidenceAccepted({ version: 9, shadowResult: evidence() }, configuration()),
      ),
    ).toEqual({});
  });

  it('treats a malformed stored result as missing evidence, not as a 500', () => {
    expect(
      capture(() =>
        assertShadowEvidenceAccepted(
          { version: 10, shadowResult: { accepted: 'yes', sampleSize: 1 } },
          configuration(),
        ),
      ).code,
    ).toBe(configVersioningErrorCodes.shadowThresholdNotMet);
    expect(
      capture(() =>
        assertShadowEvidenceAccepted({ version: 10, shadowResult: ['not', 'an', 'object'] }, configuration()),
      ).code,
    ).toBe(configVersioningErrorCodes.shadowThresholdNotMet);
  });
});
