import type {
  ConfigShadowDiff,
  ConfigShadowEvidence,
} from './config-versioning.types';

/**
 * W3.64 (`BA-config-versioning-12`): the shadow run had no verdict.
 *
 * It computed two mismatch counters, returned them, and forgot. Nothing said what
 * "acceptable" would mean, so the numbers could only be read by a human who already
 * knew what the last hundred activations looked like — and `SHADOW` was an enum value
 * no code ever wrote.
 *
 * The policy is deliberately one line: **how much of the sample is allowed to resolve
 * differently.** It is recorded in the evidence (`policyVersion`, `maxMismatchRatio`)
 * so a run judged by an older, looser threshold cannot be mistaken for a run judged by
 * today's, and it is a *ratio of tickets*, not a sum of the two counters: a single
 * ticket that changes both group and SLA is one ticket whose handling changed.
 */
export const configShadowAcceptancePolicyVersion = 1;

/**
 * Evaluates a diff against a threshold in `[0, 1]`.
 *
 * An empty sample is **not** an acceptance. "We sampled nothing" and "nothing would
 * change" are different statements, and the gate that consumes this asks for proof —
 * a deployment with no tickets yet has no proof to offer, which is why enforcement is
 * a setting an operator turns on knowingly rather than a default.
 */
export function evaluateShadowAcceptance(input: {
  readonly diff: ConfigShadowDiff;
  readonly maxMismatchRatio: number;
  readonly runAt: Date;
  readonly actorUserId: string | null;
}): ConfigShadowEvidence {
  const ratio =
    input.diff.sampleSize === 0
      ? 0
      : input.diff.ticketsWithMismatch / input.diff.sampleSize;
  const reason: ConfigShadowEvidence['reason'] =
    input.diff.sampleSize === 0
      ? 'no-sample'
      : ratio <= input.maxMismatchRatio
        ? 'accepted'
        : 'mismatch-ratio';
  return {
    ...input.diff,
    runAt: input.runAt.toISOString(),
    actorUserId: input.actorUserId,
    // Rounded to four decimals: the stored ratio is meant to be read on a screen, and
    // a float that renders as `0.30000000000000004` invites the wrong question.
    mismatchRatio: Math.round(ratio * 10_000) / 10_000,
    maxMismatchRatio: input.maxMismatchRatio,
    policyVersion: configShadowAcceptancePolicyVersion,
    accepted: reason === 'accepted',
    reason,
  };
}
