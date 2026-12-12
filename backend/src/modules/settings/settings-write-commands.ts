import {
  createReservedSettingValueError,
  createSettingCommandError,
} from './settings.error';
import { isReservedSettingValue } from './settings.redaction';
import { assertSettingKeyBudget } from './settings-value-budget';
import { validateSettingValue } from './settings-value';
import type {
  SettingDefinition,
  SettingsRegistry,
  SettingValue,
} from './settings.types';

/**
 * W3.56 (`BA-settings-06`): a settings write is a **command**, not just a value.
 *
 * The registry read answers a secret with `[REDACTED]`, so a client that echoes
 * the registry back (`PUT /settings/batch` with everything it just read) used to
 * store that placeholder as the credential — SMTP stopped authenticating and the
 * change log, being redacted, showed nothing wrong. Three explicit actions make
 * "what did you mean" answerable without guessing:
 *
 * - `replace` — the value is the new one (default, backwards compatible);
 * - `clear`   — erase the row and fall back to the default (a secret becomes
 *               unset); the change log gets a `delete` entry;
 * - `unchanged` — the key was in the payload but nothing should be written; this
 *               is what a read-modify-write loop sends for a secret it did not
 *               retype.
 */
export const settingUpdateActions = {
  replace: 'replace',
  clear: 'clear',
  unchanged: 'unchanged',
} as const;

export type SettingUpdateAction =
  (typeof settingUpdateActions)[keyof typeof settingUpdateActions];

export type SettingWriteCommand = {
  readonly key: string;
  /** Defaults to `replace`. */
  readonly action?: SettingUpdateAction;
  readonly value?: SettingValue;
};

export type SettingWritePlan = {
  readonly writes: readonly {
    readonly definition: SettingDefinition;
    readonly value: SettingValue;
  }[];
  readonly clears: readonly { readonly definition: SettingDefinition }[];
  /** Keys accepted and deliberately left as they are. */
  readonly unchanged: readonly string[];
};

/**
 * The placeholder is refused for **every** setting, not only secrets: a plain
 * string that happens to equal it is indistinguishable from "redacted" on the
 * next read, and one rule is easier to hold than a per-visibility one.
 */
export function assertSettingValueWritable(
  definition: SettingDefinition,
  value: SettingValue,
): void {
  if (isReservedSettingValue(value)) {
    throw createReservedSettingValueError(definition.key);
  }
}

export function planSettingWrites(
  registry: SettingsRegistry,
  commands: readonly SettingWriteCommand[],
): SettingWritePlan {
  const seen = new Set<string>();
  const writes: { definition: SettingDefinition; value: SettingValue }[] = [];
  const clears: { definition: SettingDefinition }[] = [];
  const unchanged: string[] = [];
  for (const command of commands) {
    if (seen.has(command.key)) {
      throw new Error('Batch must contain distinct keys');
    }
    seen.add(command.key);
    // W3.89 (`BA-settings-10`): a key over the central budget is a 400 about the
    // key, not a 404 about a key that merely does not exist. The HTTP DTO already
    // refuses it; the CLI, the install wizard and config-version imports do not go
    // through a DTO, and they must get the same answer.
    assertSettingKeyBudget(command.key);
    const definition = registry.requireDefinition(command.key);
    const action = command.action ?? settingUpdateActions.replace;
    if (action === settingUpdateActions.unchanged) {
      if (command.value !== undefined) {
        throw createSettingCommandError({
          key: command.key,
          action,
          reason: 'value_not_allowed',
        });
      }
      unchanged.push(command.key);
      continue;
    }
    if (action === settingUpdateActions.clear) {
      if (command.value !== undefined) {
        throw createSettingCommandError({
          key: command.key,
          action,
          reason: 'value_not_allowed',
        });
      }
      clears.push({ definition });
      continue;
    }
    if (action !== settingUpdateActions.replace) {
      throw createSettingCommandError({
        key: command.key,
        action: String(action),
        reason: 'unknown_action',
      });
    }
    if (command.value === undefined) {
      throw createSettingCommandError({
        key: command.key,
        action,
        reason: 'value_required',
      });
    }
    // Validate before the transaction for the same reason the write policy does:
    // a batch must not write its editable half and then fail on the rest.
    const value = validateSettingValue(definition, command.value);
    assertSettingValueWritable(definition, value);
    writes.push({ definition, value });
  }
  return { writes, clears, unchanged };
}
