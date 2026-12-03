import { ChangeLogError } from '../change-log/change-log.error';
import { changeLogErrorCodes } from '../change-log/change-log.constants';

export const settingsErrorCodes = {
  reasonRequired: changeLogErrorCodes.reasonRequired,
  /** Paket 5.3.3 (D6): an active setting would violate its `requires`. */
  dependencyUnmet: 'SETTING_DEPENDENCY_UNMET',
  /**
   * W3.26 (`BA-settings-03`): the configuration moved between the revision the
   * caller decided on and the commit. Nothing was written; re-read and retry.
   */
  configStale: 'CONFIG_STALE',
} as const;

export class SettingsError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    /** Paket 5.3.3: structured context (blocked keys, missing parents) for the UI. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SettingsError';
  }
}

/**
 * The message names the parent keys because that is what an administrator has
 * to switch on first; the details carry the same information in a shape the
 * screen can turn into links.
 */
export function createDependencyUnmetError(
  violations: readonly {
    readonly key: string;
    readonly missingKeys: readonly string[];
  }[],
): SettingsError {
  const missingKeys = [
    ...new Set(violations.flatMap((violation) => violation.missingKeys)),
  ];
  const blocked = violations.map((violation) => violation.key).join(', ');
  return new SettingsError(
    `Setting dependencies are not met for: ${blocked}. Switch on: ${missingKeys.join(', ')}`,
    settingsErrorCodes.dependencyUnmet,
    {
      violations: violations.map((violation) => ({
        key: violation.key,
        missingKeys: [...violation.missingKeys],
      })),
      keys: missingKeys,
    },
  );
}

/**
 * The conflict is reported as "stale", never as a dependency problem: the
 * caller's own request was consistent with the configuration it saw, so telling
 * it which parent is missing would describe somebody else's change as a mistake
 * in this one.
 */
export function createConfigStaleError(input: {
  readonly expectedRevision: bigint | null;
  readonly actualRevision: bigint | null;
  readonly retryable: boolean;
}): SettingsError {
  const expected =
    input.expectedRevision === null ? null : String(input.expectedRevision);
  const actual = input.actualRevision === null ? null : String(input.actualRevision);
  return new SettingsError(
    expected === null
      ? 'Settings changed concurrently; reload the configuration and retry'
      : `Settings changed concurrently: expected revision ${expected}, current is ${actual ?? 'unknown'}. Reload the configuration and retry`,
    settingsErrorCodes.configStale,
    {
      expectedRevision: expected,
      actualRevision: actual,
      retryable: input.retryable,
    },
  );
}

export function mapChangeLogErrorToSettingsError(error: unknown): never {
  if (
    error instanceof ChangeLogError &&
    error.code === changeLogErrorCodes.reasonRequired
  ) {
    throw new SettingsError(
      'A reason is required for this settings change',
      settingsErrorCodes.reasonRequired,
    );
  }
  throw error;
}
