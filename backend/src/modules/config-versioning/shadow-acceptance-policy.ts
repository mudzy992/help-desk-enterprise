import type {
  ConfigShadowCoverage,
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
 * differently** - plus, since W3.91, **how much of the configuration space the sample
 * must have reached** before its "nothing changed" is allowed to mean anything. It is recorded in the evidence (`policyVersion`, `maxMismatchRatio`)
 * so a run judged by an older, looser threshold cannot be mistaken for a run judged by
 * today's, and it is a *ratio of tickets*, not a sum of the two counters: a single
 * ticket that changes both group and SLA is one ticket whose handling changed.
 */
/**
 * W3.91 (`BA-config-versioning-18`): version 2 adds **coverage** to the verdict.
 *
 * A version-1 run judged a flat "last 200 tickets" sample against one ratio. Its
 * verdict is still readable (the fields it wrote are unchanged), but it cannot claim
 * to have covered configurations it never selected - which is why the threshold that
 * reads coverage (`minCoverageRatio`) treats a run without coverage as unusable
 * rather than as a pass.
 */
export const configShadowAcceptancePolicyVersion = 2;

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
  readonly coverage: ConfigShadowCoverage;
  readonly maxMismatchRatio: number;
  /** W3.91: 0 means "coverage is reported, not enforced". */
  readonly minCoverageRatio: number;
  readonly runAt: Date;
  readonly actorUserId: string | null;
}): ConfigShadowEvidence {
  const ratio =
    input.diff.sampleSize === 0
      ? 0
      : input.diff.ticketsWithMismatch / input.diff.sampleSize;
  // Order matters: "we sampled nothing" is a stronger statement than "we sampled too
  // narrowly", and both are stronger than "we sampled enough and it moved".
  const reason: ConfigShadowEvidence['reason'] =
    input.diff.sampleSize === 0
      ? 'no-sample'
      : input.coverage.ratio < input.minCoverageRatio
        ? 'coverage'
        : ratio <= input.maxMismatchRatio
          ? 'accepted'
          : 'mismatch-ratio';
  return {
    ...input.diff,
    coverage: input.coverage,
    minCoverageRatio: input.minCoverageRatio,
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
