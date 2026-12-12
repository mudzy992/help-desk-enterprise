import { SettingsError, settingsErrorCodes } from './settings.error';
import type {
  SettingContentKind,
  SettingDefinition,
  SettingValue,
} from './settings.types';

/**
 * W3.89 (`BA-settings-10`): one place that answers "how big may a setting be".
 *
 * Before this module the answer depended on which door the value came through:
 * `key` had only `MinLength(1)` in the DTO, a string value had **no** central
 * limit at all, `AppSetting.value` is an unbounded Prisma `Json` column, and a
 * number was refused for `NaN` but accepted as `Infinity`. A privileged or
 * compromised writer could therefore store megabytes in a single key: the row,
 * every snapshot, every change-log diff and each realtime payload carried it
 * from then on. The route's body limit only bounds one HTTP request — it says
 * nothing about a CLI import, an install profile, or a replayed snapshot.
 *
 * The budget is deliberately **central** and **content-kind aware**: an ordinary
 * string is not a certificate, and a JSON registry is not a host name. The
 * registry only has to say *what kind of text* a definition holds.
 */

/**
 * The longest key the registry accepts. The longest real key today is 73
 * characters (`private.security.rateLimits.passwordLogin.accountDelayStartsAfterFailures`),
 * so 128 leaves room for naming, not for payloads.
 */
export const settingsKeyMaxLength = 128;

export type SettingValueBudget = {
  /** Characters (UTF-16 code units), the limit a text column and an input share. */
  readonly maxChars: number;
  /** UTF-8 bytes — what memory, the change-log budget and the wire actually pay for. */
  readonly maxBytes: number;
};

/**
 * Per content kind, not per key: a definition picks a kind and inherits both
 * limits. `text` is the default, so the common case needs no annotation at all.
 *
 * - `text` — names, URLs, filters, CSV lists. The largest real default is 84
 *   characters, so 4096 is a ceiling that only a mistaken or hostile write hits.
 * - `json` — JSON registries and maps (e-mail templates, OU overrides, redaction
 *   patterns). The shipped template registry serialises to ~20.5 KB, which is why
 *   the ceiling is 64 K characters rather than the text one.
 * - `pem` — a certificate chain plus private key. ASCII by definition, so the byte
 *   limit equals the character limit.
 *
 * `maxBytes` is intentionally *not* `4 * maxChars`: it is the limit that actually
 * bites on a 3-byte-per-character string, which is exactly the shape an oversized
 * "innocent" text value takes when someone pads it.
 */
export const settingValueBudgets: Readonly<Record<SettingContentKind, SettingValueBudget>> = {
  text: { maxChars: 4_096, maxBytes: 8_192 },
  json: { maxChars: 65_536, maxBytes: 196_608 },
  pem: { maxChars: 32_768, maxBytes: 32_768 },
};

/**
 * The range every numeric setting is held to, on top of its own `assertValue`
 * range. `Number.MAX_SAFE_INTEGER` is the largest value JavaScript can compare
 * and round-trip exactly; anything beyond it is already a distorted number, and
 * `Infinity`/`-Infinity`/`NaN` are not numbers a configuration can act on.
 */
export const maximumSettingNumberMagnitude = Number.MAX_SAFE_INTEGER;

export function settingContentKind(definition: SettingDefinition): SettingContentKind {
  return definition.contentKind ?? 'text';
}

export function settingValueBudget(definition: SettingDefinition): SettingValueBudget {
  return settingValueBudgets[settingContentKind(definition)];
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * The refused **value** is never echoed: for a `secret` it is a credential, and
 * for any other key it may be the very payload that was too big to store. Only
 * sizes travel — enough to fix the input, not enough to leak it.
 */
export function assertSettingKeyBudget(key: string): void {
  const chars = key.length;
  if (chars <= settingsKeyMaxLength) {
    return;
  }
  throw new SettingsError(
    `Setting key is ${chars} characters; keys are limited to ${settingsKeyMaxLength}`,
    settingsErrorCodes.valueTooLarge,
    {
      key: null,
      contentKind: 'key',
      maxChars: settingsKeyMaxLength,
      actualChars: chars,
    },
  );
}

function tooLong(
  definition: SettingDefinition,
  contentKind: SettingContentKind,
  limits: SettingValueBudget,
  actual: { readonly chars: number; readonly bytes: number },
): SettingsError {
  const detail =
    actual.bytes > limits.maxBytes
      ? `${actual.bytes} bytes (limit ${limits.maxBytes})`
      : `${actual.chars} characters (limit ${limits.maxChars})`;
  return new SettingsError(
    `Setting ${definition.key} is a ${contentKind} setting of ${detail}`,
    settingsErrorCodes.valueTooLarge,
    {
      key: definition.key,
      contentKind,
      maxChars: limits.maxChars,
      maxBytes: limits.maxBytes,
      actualChars: actual.chars,
      actualBytes: actual.bytes,
    },
  );
}

export function assertSettingStringBudget(definition: SettingDefinition, value: string): void {
  const limits = settingValueBudget(definition);
  const actual = { chars: value.length, bytes: utf8ByteLength(value) };
  if (actual.chars <= limits.maxChars && actual.bytes <= limits.maxBytes) {
    return;
  }
  throw tooLong(definition, settingContentKind(definition), limits, actual);
}

/**
 * Runs **before** the definition's own `assertValue`, so a non-finite number is
 * refused by the same central rule for every key instead of depending on whether
 * a definition remembered to range-check it.
 */
export function assertSettingNumberBudget(definition: SettingDefinition, value: number): void {
  if (!Number.isFinite(value) || Math.abs(value) > maximumSettingNumberMagnitude) {
    throw new SettingsError(
      `Setting ${definition.key} must be a finite number within ±${maximumSettingNumberMagnitude}`,
      settingsErrorCodes.valueTooLarge,
      {
        key: definition.key,
        contentKind: 'number',
        maxMagnitude: maximumSettingNumberMagnitude,
        // `String()` of a non-finite number is safe to echo: `Infinity`, `NaN`.
        actual: Number.isFinite(value) ? 'out_of_safe_range' : String(value),
      },
    );
  }
}

export function assertSettingValueBudget(
  definition: SettingDefinition,
  value: SettingValue,
): void {
  if (typeof value === 'string') {
    assertSettingStringBudget(definition, value);
    return;
  }
  if (typeof value === 'number') {
    assertSettingNumberBudget(definition, value);
  }
}
