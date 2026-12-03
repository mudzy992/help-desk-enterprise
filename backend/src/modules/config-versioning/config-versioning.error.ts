import {
  configVersioningErrorCodes,
  type ConfigVersioningErrorCode,
} from './config-versioning.constants';
import type { ConfigValidationIssue } from './config-versioning.types';

export class ConfigVersioningError extends Error {
  constructor(
    readonly code: ConfigVersioningErrorCode,
    readonly details?: readonly ConfigValidationIssue[],
    /**
     * W3.27 (`BA-config-versioning-04`): structured context for refusals that are
     * not validation issues - which version, which status was expected, whether a
     * retry can help. Kept separate from `details` so the existing
     * `details: issues[]` contract does not change shape.
     */
    readonly context?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'ConfigVersioningError';
  }
}

export function isConfigVersioningError(
  error: unknown,
): error is ConfigVersioningError {
  return error instanceof ConfigVersioningError;
}

export { configVersioningErrorCodes };
