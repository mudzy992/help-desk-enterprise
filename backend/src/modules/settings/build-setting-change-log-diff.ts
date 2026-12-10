import { buildChangeLogDiff } from '../change-log/build-change-log-diff';
import {
  joinChangeLogPath,
  readChangeLogPathTokens,
} from '../change-log/change-log-path';
import {
  changeLogActions,
  changeLogEntityTypes,
} from '../change-log/change-log.constants';
import type {
  ChangeLogDiffEntry,
  ChangeLogDiffPayload,
  JsonValue,
} from '../change-log/change-log.types';
import { redactIfSecret } from './settings.redaction';
import type { SettingDependentReset } from './plan-dependent-resets';
import type { SettingDefinition, SettingValue } from './settings.types';

export function buildSettingChangeLogDiff(input: {
  readonly definition: SettingDefinition;
  readonly action: 'create' | 'update';
  readonly beforeValue: SettingValue | undefined;
  readonly afterValue: SettingValue;
  /**
   * Paket 5.3.3 (D7): switching a setting off resets everything that depends on
   * it, and that is one logical change — so the list of keys belongs in the
   * entry of the setting that caused it, not in one entry per reset key.
   */
  readonly resetDependents?: readonly Omit<SettingDependentReset, 'causedBy'>[];
  /**
   * W3.55 (`BA-settings-04`): set only when something other than the registry
   * API wrote the key (`install`/`system`). The entry then says who did it, so
   * "who set the install profile" is answerable from the log alone. Ordinary
   * administrator writes stay byte-identical to before — no field, no diff line.
   */
  readonly writeSource?: 'install' | 'system';
}): ChangeLogDiffPayload {
  const created = input.action === 'create';
  const diff = buildChangeLogDiff({
    action: created ? changeLogActions.create : changeLogActions.update,
    resourceType: changeLogEntityTypes.setting,
    resourceId: input.definition.key,
    // W3.19 (`BA-clog-03`): a created setting did not exist before, so its
    // "before" is empty. Passing the state with a `null` value made the row say
    // "created" with `changes: []` whenever the new value was the empty one.
    before: created ? {} : toRawSettingState(input.definition, input.beforeValue),
    after: toRawSettingState(input.definition, input.afterValue),
  });
  const after = toLoggedSettingState(input.definition, input.afterValue);
  const resetEntries = toLoggedResetEntries(input.resetDependents ?? []);
  // W3.55: provenance lives beside the state, never inside the setting value, so
  // a reader can still tell "what the value is" from "who wrote it".
  const provenance: Record<string, JsonValue> =
    input.writeSource === undefined ? {} : { writeSource: input.writeSource };
  const afterWithMeta: Record<string, JsonValue> = {
    ...(after as Record<string, JsonValue>),
    ...(resetEntries.length === 0 ? {} : { resetDependents: resetEntries as JsonValue }),
    ...provenance,
  };
  return {
    ...diff,
    before: created ? {} : toLoggedSettingState(input.definition, input.beforeValue),
    after: afterWithMeta,
    changes: [
      ...diff.changes.map((entry) => redactDiffEntry(input.definition, entry)),
      ...(resetEntries.length === 0
        ? []
        : [
            {
              op: 'add' as const,
              path: joinChangeLogPath('', 'resetDependents'),
              after: resetEntries as JsonValue,
            },
          ]),
      ...(input.writeSource === undefined
        ? []
        : [
            {
              op: 'add' as const,
              path: joinChangeLogPath('', 'writeSource'),
              after: input.writeSource as JsonValue,
            },
          ]),
    ],
  };
}

/**
 * The entry lists **keys and actions only**: the action says what happened
 * (default written back, or row erased for secrets and for keys that have no
 * default), and no setting value — secret or not — needs to travel into the log
 * to describe a dependency reset.
 */
function toLoggedResetEntries(
  resets: readonly Omit<SettingDependentReset, 'causedBy'>[],
): readonly JsonValue[] {
  return resets.map((reset) => ({
    key: reset.key,
    action: reset.action,
  }));
}

export function toLoggedSettingState(
  definition: SettingDefinition,
  value: SettingValue | undefined,
): JsonValue {
  return {
    key: definition.key,
    visibility: definition.visibility,
    value: toLoggedSettingValue(definition, value),
  };
}

function toRawSettingState(
  definition: SettingDefinition,
  value: SettingValue | undefined,
): JsonValue {
  return {
    key: definition.key,
    visibility: definition.visibility,
    value: value ?? null,
  };
}

function toLoggedSettingValue(
  definition: SettingDefinition,
  value: SettingValue | undefined,
): JsonValue {
  if (value === undefined) {
    return null;
  }
  return redactIfSecret(definition.visibility, value) as JsonValue;
}

/**
 * W3.17 (`BA-clog-01`): redaction rewrites the side that exists. An `add` has no
 * `before` and a `remove` has no `after`, and writing one back as `null` would
 * recreate exactly the overloaded value the op model removed.
 */
function redactDiffEntry(
  definition: SettingDefinition,
  entry: ChangeLogDiffEntry,
): ChangeLogDiffEntry {
  /*
    W3.70 (`BA-clog-06`): this compared the path to the literal `value`, which is a
    dot-era string. Once paths became JSON Pointers (`/value`) the comparison
    missed, and a `secret` setting's plaintext travelled into `changes` while the
    snapshots were redacted — caught by the settings leak tests, not by reasoning.
    The token comparison reads both languages, so a legacy row keeps its rule.
  */
  const tokens = readChangeLogPathTokens(entry.path);
  if (tokens.length !== 1 || tokens[0] !== 'value') {
    return entry;
  }
  if (entry.op === 'add') {
    return { ...entry, after: loggedValue(definition, entry.after) };
  }
  if (entry.op === 'remove') {
    return { ...entry, before: loggedValue(definition, entry.before) };
  }
  return {
    ...entry,
    before: loggedValue(definition, entry.before),
    after: loggedValue(definition, entry.after),
  };
}

function loggedValue(
  definition: SettingDefinition,
  value: JsonValue,
): JsonValue {
  if (value === null) {
    return null;
  }
  return redactIfSecret(definition.visibility, value) as JsonValue;
}
