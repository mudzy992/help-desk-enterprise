import { evaluateShadowAcceptance } from './shadow-acceptance-policy';
import type { ConfigShadowDiff } from './config-versioning.types';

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

function evaluate(
  value: ConfigShadowDiff,
  maxMismatchRatio: number,
  actorUserId: string | null = 'user-1',
) {
  return evaluateShadowAcceptance({ diff: value, maxMismatchRatio, runAt, actorUserId });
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
      policyVersion: 1,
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
});
