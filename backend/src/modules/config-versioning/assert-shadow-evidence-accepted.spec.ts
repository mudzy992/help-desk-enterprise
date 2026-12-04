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
    policyVersion: 1,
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
