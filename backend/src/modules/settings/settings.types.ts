import type { SettingCategoryId } from './setting-categories';

export type SettingVisibility = 'public' | 'private' | 'secret';

export type SettingValueTypeName = 'string' | 'number' | 'boolean';

export type SettingValue = string | number | boolean;

/**
 * W3.55 (`BA-settings-04`): who is allowed to write a key.
 *
 * `registry` (the default) is the ordinary path: `PUT /settings` with
 * `settings.write`. `workflow` means the value is bookkeeping of a process the
 * registry screen only reports — the install wizard, the post-install checklist —
 * and the registry API must not be able to forge it: an install profile that was
 * never chosen, a step marked "answered" that nobody answered, a checklist
 * dismissed by a runbook script. Those keys are written by the owning workflow
 * with an explicit `source`, and the change log names that source.
 */
export type SettingWritePolicy = 'registry' | 'workflow';

/**
 * Where a write came from. It is not a permission the caller can grant itself:
 * the registry controller never sets it, so an API request is always `admin`.
 * The value is recorded in the change-log entry (`writeSource`) for anything
 * other than `admin`, so "who wrote this install marker" has an answer.
 */
export type SettingsWriteSource = 'admin' | 'install' | 'system';

/**
 * Paket 5.3.3 (D6): a condition another setting has to satisfy before this one
 * may be *active*. `equals`/`oneOf` compare the effective value (stored value,
 * otherwise the default), `isSet` asks whether a stored row exists (the only
 * question that can be asked about a secret, which has no readable value), and
 * `notEmpty` asks for a value that is actually filled in.
 */
export type SettingCondition =
  | { readonly key: string; readonly equals: SettingValue }
  | { readonly key: string; readonly oneOf: readonly SettingValue[] }
  | { readonly key: string; readonly isSet: true }
  | { readonly key: string; readonly notEmpty: true };

/**
 * W3.89 (`BA-settings-10`): what kind of text a string setting holds. It is the
 * only thing a definition has to say to get a size budget: `text` (the default)
 * covers names, URLs, filters and CSV lists, `json` the registries and maps that
 * are stored as a string, `pem` a certificate chain plus private key.
 */
export type SettingContentKind = 'text' | 'json' | 'pem';

interface SettingDefinitionCommon {
  readonly key: string;
  readonly description: string;
  readonly categoryId: SettingCategoryId;
  readonly isRequired: boolean;
  readonly valueType: SettingValueTypeName;
  readonly allowedValues?: readonly string[];
  /**
   * Paket 5.4.1 (fix): the one value of a text setting that means "switched
   * off" — e.g. provider `none` among `none | turnstile`. Without it every
   * non-empty text counts as "on", so a parent that is switched off by choosing
   * its off-value would look still on, its dependents would not be offered for
   * reset, and the save would be refused. Must be one of `allowedValues`.
   */
  readonly inactiveValue?: string;
  readonly assertValue?: (value: SettingValue) => void;
  /**
   * Paket 5.3.3 (D4): i18n key of the human title shown for this setting.
   * Defaults to `settings.registry.keys.<key>`, the dictionary the screens have
   * used since paket 4.1 — so a definition only names this when it needs a
   * different place in the dictionary.
   */
  readonly titleKey?: string;
  /** i18n key of the full explanation; defaults to `settings.registry.help.<key>`. */
  readonly helpKey?: string;
  /** Optional visual grouping inside the category (stable, free-form id). */
  readonly group?: string;
  /** Conditions that must hold before this setting may be active. */
  readonly requires?: readonly SettingCondition[];
  /**
   * IN18/W3.55: who owns the value. `workflow` keys are not editable through the
   * registry API at all — `PUT /settings` and `PUT /settings/batch` refuse them
   * with `SETTING_READ_ONLY` (403) before anything is written, and the registry
   * listing still marks them read-only for the screen. The owning workflow writes
   * them with `source: 'install' | 'system'`.
   */
  readonly writePolicy?: SettingWritePolicy;
  /**
   * W3.89 (`BA-settings-10`): the size class of a string value, see
   * `SettingContentKind`. Defaults to `text`; only definitions that legitimately
   * hold more than an ordinary text setting name one.
   */
  readonly contentKind?: SettingContentKind;
}

export interface PublicSettingDefinition extends SettingDefinitionCommon {
  readonly visibility: 'public';
  readonly defaultValue?: SettingValue;
}

export interface PrivateSettingDefinition extends SettingDefinitionCommon {
  readonly visibility: 'private';
  readonly defaultValue?: SettingValue;
}

export interface SecretSettingDefinition extends SettingDefinitionCommon {
  readonly visibility: 'secret';
}

export type SettingDefinition =
  | PublicSettingDefinition
  | PrivateSettingDefinition
  | SecretSettingDefinition;

export interface SettingsRegistry {
  readonly definitions: readonly SettingDefinition[];
  getDefinition(key: string): SettingDefinition | undefined;
  requireDefinition(key: string): SettingDefinition;
  listByVisibility(visibility: SettingVisibility): readonly SettingDefinition[];
}

export type SettingsMutationInput = {
  readonly reason: string;
  readonly actorUserId: string | null;
  /**
   * W3.57 (`BA-settings-07`): the correlation id of the operation, when the
   * caller knows one. An HTTP caller leaves it out and the middleware's
   * `x-request-id` is used; a job, CLI or install workflow names its own so the
   * rows it writes can be found again. Invalid ids are refused, not replaced.
   */
  readonly requestId?: string | null;
};

export type SettingRegistryEntry = {
  readonly key: string;
  readonly description: string;
  /** Paket 5.3.3 (D4): resolved i18n keys — title is the human text, help the modal body. */
  readonly titleKey: string;
  readonly helpKey: string;
  readonly group: string | null;
  readonly requires: readonly SettingCondition[];
  readonly categoryId: SettingCategoryId;
  readonly categoryIcon: string;
  readonly categoryPriority: number;
  readonly valueType: SettingValueTypeName;
  readonly visibility: SettingVisibility;
  readonly isRequired: boolean;
  readonly defaultValue: SettingValue | null;
  readonly value: SettingValue | null;
  readonly isSet: boolean;
  readonly allowedValues?: readonly string[];
  /** The text value that means "switched off" (see `SettingDefinitionCommon`). */
  readonly inactiveValue?: string;
  /**
   * IN18/W3.55: `writePolicy === 'workflow'` — the registry screen offers no
   * editor, and (since W3.55) the API refuses the write too.
   */
  readonly readOnly: boolean;
  /** W3.55: the policy itself, so a client need not infer it from `readOnly`. */
  readonly writePolicy: SettingWritePolicy;
};
