import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigVersioningConfiguration } from './config-versioning.types';

/**
 * W3.64 (`BA-config-versioning-12`): turning shadow mode into a gate.
 *
 * The finding asked for an acceptance threshold that **blocks** activation. Blocking
 * unconditionally would have been a deployment surprise: `shadowModeEnabled` defaults
 * to true, so every installation would have stopped activating versions until somebody
 * ran a shadow, in an order nothing enforced. Enforcement is therefore its own
 * setting (`shadowRequireAcceptedRun`), off by default, and only meaningful while
 * shadow mode is on.
 *
 * When it is on, activation must carry evidence that
 * 1. exists at all (`no-run`), and
 * 2. was judged **accepted** (`mismatch-ratio`).
 *
 * The evidence cannot be stale with respect to the snapshot: a version's snapshot is
 * written once and never updated, and only a shadow run writes the evidence. What the
 * check reads under the activation lock is exactly what the run left there.
 */
export function assertShadowEvidenceAccepted(
  candidate: {
    readonly version: number;
    readonly shadowResult: unknown;
  },
  configuration: ConfigVersioningConfiguration,
): void {
  if (!configuration.shadowModeEnabled || !configuration.shadowRequireAcceptedRun) {
    return;
  }
  const evidence = readShadowEvidence(candidate.shadowResult);
  if (evidence === null) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.shadowThresholdNotMet,
      undefined,
      {
        reason: 'no-run',
        version: candidate.version,
        maxMismatchRatio: configuration.shadowMaxMismatchRatio,
      },
    );
  }
  if (!evidence.accepted) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.shadowThresholdNotMet,
      undefined,
      {
        reason: 'mismatch-ratio',
        version: candidate.version,
        sampleSize: evidence.sampleSize,
        ticketsWithMismatch: evidence.ticketsWithMismatch,
        mismatchRatio: evidence.mismatchRatio,
        maxMismatchRatio: evidence.maxMismatchRatio,
        runAt: evidence.runAt,
      },
    );
  }
}

/**
 * Reads the stored result defensively: it is JSON written by an older release of this
 * code as easily as by today's, and a malformed row must make the gate say "no usable
 * evidence" instead of throwing a 500 on a screen that is trying to be careful.
 */
export function readShadowEvidence(value: unknown): {
  readonly accepted: boolean;
  readonly sampleSize: number;
  readonly ticketsWithMismatch: number;
  readonly mismatchRatio: number;
  readonly maxMismatchRatio: number;
  readonly runAt: string;
} | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.accepted !== 'boolean' ||
    typeof row.sampleSize !== 'number' ||
    typeof row.ticketsWithMismatch !== 'number' ||
    typeof row.mismatchRatio !== 'number' ||
    typeof row.maxMismatchRatio !== 'number' ||
    typeof row.runAt !== 'string'
  ) {
    return null;
  }
  return {
    accepted: row.accepted,
    sampleSize: row.sampleSize,
    ticketsWithMismatch: row.ticketsWithMismatch,
    mismatchRatio: row.mismatchRatio,
    maxMismatchRatio: row.maxMismatchRatio,
    runAt: row.runAt,
  };
}
