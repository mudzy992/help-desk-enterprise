import { ChangeLogError } from '../change-log/change-log.error';
import { redactedSecretPlaceholder } from './settings.redaction';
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
  /**
   * W3.55 (`BA-settings-04`): the key is bookkeeping of the install workflow, not
   * configuration. Stable 403 with the key names, so a client can tell "you may
   * not edit this" from "you may not edit anything".
   */
  readOnly: 'SETTING_READ_ONLY',
  /**
   * W3.56 (`BA-settings-06`): the value is the placeholder a read hands out for a
   * secret. Storing it would overwrite a working credential with `[REDACTED]`,
   * and the redacted change log could not show the loss.
   */
  valueReserved: 'SETTING_VALUE_RESERVED',
  /**
   * W3.56: the command itself is contradictory — a `replace` without a value, a
   * `clear`/`unchanged` with one, or an unknown action. Nothing is written.
   */
  commandInvalid: 'SETTING_WRITE_COMMAND_INVALID',
  /**
   * W3.57 (`BA-settings-07`): a caller named a correlation id the shared policy
   * (W1.6) cannot accept. Refused instead of replaced: the caller is looking for
   * *that* id in the change log, and writing a different one would make its
   * search find nothing while claiming it succeeded.
   */
  requestIdInvalid: 'SETTING_REQUEST_ID_INVALID',
  /**
   * W3.59 (`BA-settings-09`): the preview a confirmation was based on is no
   * longer what would happen — the revision moved, or the plan changed shape.
   * 409, and nothing is written: retrying means previewing again.
   */
  previewStale: 'SETTINGS_PREVIEW_STALE',
  /** W3.59: the token is malformed, or it belongs to another actor or key. */
  previewInvalid: 'SETTINGS_PREVIEW_INVALID',
  /** W3.59: `If-Match` was sent but is not an ETag this API issues. */
  preconditionInvalid: 'SETTINGS_PRECONDITION_INVALID',
  /**
   * W3.80 (`BA-clog-16`): the change log refused the diff - it is not JSON, or it
   * is over the depth/node/string/byte budget. The settings write is inside the
   * same transaction, so nothing was stored and nothing was audited. 422: the
   * request was understood, and this value cannot be recorded.
   */
  /**
   * W3.89 (`BA-settings-10`): the key, the string or the number is outside the
   * central budget (`settings-value-budget.ts`). 400, and nothing is written: a
   * value too large to store is refused before the transaction opens, so a batch
   * cannot commit its acceptable half and then fail.
   */
  valueTooLarge: 'SETTING_VALUE_TOO_LARGE',
  changeLogRefused: 'SETTING_CHANGE_LOG_REFUSED',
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

/**
 * One code for one refusal: the screen shows a sentence per key, and a direct API
 * client gets the list it tried to write instead of a generic "forbidden".
 */
export function createReadOnlySettingError(keys: readonly string[]): SettingsError {
  return new SettingsError(
    `Setting is written by the install workflow and cannot be edited here: ${keys.join(', ')}`,
    settingsErrorCodes.readOnly,
    { keys: [...keys], writePolicy: 'workflow', source: 'admin' },
  );
}

/**
 * W3.56: one refusal for the whole value, never a silent "treated as unchanged".
 * A client that sends the redaction marker believes it is passing a secret; only
 * an explicit `unchanged` says "keep what is stored".
 */
export function createReservedSettingValueError(key: string): SettingsError {
  return new SettingsError(
    `Setting ${key} cannot store the redaction placeholder; omit the value or send action "unchanged"`,
    settingsErrorCodes.valueReserved,
    { key, reservedValue: redactedSecretPlaceholder, action: 'unchanged' },
  );
}

/**
 * W3.56: `replace` needs a value, `clear` and `unchanged` forbid one. Refusing
 * the contradiction is what makes the three commands unambiguous.
 */
export function createSettingCommandError(input: {
  readonly key: string;
  readonly action: string;
  readonly reason: 'value_required' | 'value_not_allowed' | 'unknown_action';
}): SettingsError {
  const detail =
    input.reason === 'value_required'
      ? 'requires a value'
      : input.reason === 'value_not_allowed'
        ? 'must not carry a value'
        : 'is not a known action';
  return new SettingsError(
    `Setting command for ${input.key} ${detail}: ${input.action}`,
    settingsErrorCodes.commandInvalid,
    { key: input.key, action: input.action, reason: input.reason },
  );
}

/**
 * W3.57: the explicit id, quoted as it was sent (truncated), with the rule that
 * rejected it — 128 characters, `A-Za-z0-9._:-` only, not empty.
 */
export function createSettingRequestIdInvalidError(
  requestId: unknown,
): SettingsError {
  const shown =
    typeof requestId === 'string' && requestId.length > 0
      ? [...requestId].slice(0, 64).join('')
      : String(requestId);
  return new SettingsError(
    `Settings request id is not a valid correlation id: ${shown}`,
    settingsErrorCodes.requestIdInvalid,
    {
      maxLength: 128,
      allowed: 'A-Za-z0-9._:-',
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
  // W3.80: a value this installation cannot record is a client answer, not a 500.
  // The refusal carries its own budget message, which the caller can act on.
  if (
    error instanceof ChangeLogError &&
    (error.code === changeLogErrorCodes.diffNotJson ||
      error.code === changeLogErrorCodes.diffBudgetExceeded)
  ) {
    throw new SettingsError(error.message, settingsErrorCodes.changeLogRefused, {
      changeLogCode: error.code,
    });
  }
  throw error;
}
