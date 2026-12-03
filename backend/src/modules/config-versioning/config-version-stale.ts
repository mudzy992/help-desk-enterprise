import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';

/**
 * W3.27 (`BA-config-versioning-04`): the configuration version moved between the
 * caller's decision and the commit, so nothing was written.
 *
 * The code is `CONFIG_STALE`, the same one the settings writer uses (`W3.26`): to
 * an administrator both situations read identically - "somebody else changed the
 * configuration while this screen was open, reload" - so they map to one message
 * and one HTTP status (409) instead of two near-duplicates.
 */
export function createConfigVersionStaleError(input: {
  readonly version: number | null;
  readonly expectedStatus: string | null;
  readonly actualStatus?: string | null;
}): ConfigVersioningError {
  return new ConfigVersioningError(
    configVersioningErrorCodes.stale,
    undefined,
    {
      version: input.version,
      expectedStatus: input.expectedStatus,
      actualStatus: input.actualStatus ?? null,
      retryable: true,
    },
  );
}
