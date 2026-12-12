import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { applicationSettings } from './definitions/application-settings';
import { UpdateSettingDto } from './dto/update-setting.dto';
import { SettingsBatchEntryDto } from './dto/update-settings-batch.dto';
import { mapSettingsError } from './map-settings-error';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingCategoryIds } from './setting-categories';
import { settingKeys } from './setting-keys';
import { SettingsError, settingsErrorCodes } from './settings.error';
import { validateSettingValue } from './settings-value';
import {
  assertSettingKeyBudget,
  assertSettingNumberBudget,
  assertSettingStringBudget,
  maximumSettingNumberMagnitude,
  settingContentKind,
  settingValueBudget,
  settingValueBudgets,
  settingsKeyMaxLength,
  utf8ByteLength,
} from './settings-value-budget';
import { planSettingWrites } from './settings-write-commands';
import type { SettingContentKind, SettingDefinition } from './settings.types';

/**
 * W3.89 (`BA-settings-10`): before this package the size of a setting depended on
 * which door it came through — `key` had only `MinLength(1)`, a string had no
 * central limit, `AppSetting.value` is an unbounded `Json` column, and `Infinity`
 * was a legal number. These tests pin the central budget: it refuses oversized
 * keys, strings and non-finite numbers **before** the transaction, for every
 * writer, and it never echoes the refused value back.
 */
const definition = (
  overrides: Partial<SettingDefinition> & Pick<SettingDefinition, 'key'>,
): SettingDefinition =>
  ({
    description: 'test setting',
    categoryId: settingCategoryIds.privateObservability,
    isRequired: false,
    valueType: 'string',
    visibility: 'private',
    ...overrides,
  }) as SettingDefinition;

const text = (key = 'private.test.text', extra: Partial<SettingDefinition> = {}) =>
  definition({ key, defaultValue: '', ...extra });

const coded = (run: () => void): SettingsError => {
  try {
    run();
  } catch (error) {
    if (error instanceof SettingsError) return error;
    throw error;
  }
  throw new Error('expected a SettingsError, nothing was thrown');
};

describe('setting value budget (W3.89)', () => {
  describe('key budget', () => {
    it('accepts a key at the limit and refuses the one past it', () => {
      const atLimit = `p${'k'.repeat(settingsKeyMaxLength - 1)}`;
      expect(atLimit).toHaveLength(settingsKeyMaxLength);
      expect(() => assertSettingKeyBudget(atLimit)).not.toThrow();

      const error = coded(() => assertSettingKeyBudget(`${atLimit}k`));
      expect(error.code).toBe(settingsErrorCodes.valueTooLarge);
      // A key is not a secret, so naming its size is safe and actionable.
      expect(error.message).toContain(String(settingsKeyMaxLength));
      expect(error.details).toMatchObject({
        contentKind: 'key',
        maxChars: settingsKeyMaxLength,
        actualChars: settingsKeyMaxLength + 1,
      });
    });

    it('answers 400 about the key, not 404 about an unknown key', () => {
      const registry = createSettingsRegistry(applicationSettings);
      // Long enough that no definition could ever match it.
      const error = coded(() =>
        planSettingWrites(registry, [{ key: `x${'y'.repeat(200)}`, value: 'v' }]),
      );
      expect(error.code).toBe(settingsErrorCodes.valueTooLarge);
      expect(error.message).not.toContain('Unknown setting key');
      expect(mapSettingsError(error).getStatus()).toBe(400);
    });

    it('is refused by the HTTP DTO before any service is constructed', async () => {
      const tooLong = plainToInstance(UpdateSettingDto, {
        key: `p${'k'.repeat(settingsKeyMaxLength)}`,
        value: 'v',
        reason: 'test',
      });
      const errors = await validate(tooLong);
      expect(errors.flatMap((entry) => Object.keys(entry.constraints ?? {}))).toContain('maxLength');

      const batchKey = plainToInstance(SettingsBatchEntryDto, { key: `p${'k'.repeat(settingsKeyMaxLength)}` });
      expect(await validate(batchKey)).toHaveLength(1);

      const ok = plainToInstance(UpdateSettingDto, {
        key: `p${'k'.repeat(settingsKeyMaxLength - 1)}`,
        value: 'v',
        reason: 'test',
      });
      expect(await validate(ok)).toHaveLength(0);
    });
  });

  describe('string budget', () => {
    it('accepts a text value at the limit and refuses the one past it', () => {
      const target = text();
      const { maxChars } = settingValueBudget(target);
      expect(() => assertSettingStringBudget(target, 'a'.repeat(maxChars))).not.toThrow();

      const error = coded(() => assertSettingStringBudget(target, 'a'.repeat(maxChars + 1)));
      expect(error.code).toBe(settingsErrorCodes.valueTooLarge);
      expect(error.message).toContain(`limit ${maxChars}`);
      expect(error.message).toContain(target.key);
    });

    it('counts bytes, not only characters: 3-byte text hits the ceiling first', () => {
      const target = text();
      const { maxChars, maxBytes } = settingValueBudget(target);
      // Characters fit, bytes do not - the shape padding takes in real life.
      const heavy = '€'.repeat(maxChars);
      expect(heavy.length).toBeLessThanOrEqual(maxChars);
      expect(utf8ByteLength(heavy)).toBeGreaterThan(maxBytes);

      const error = coded(() => assertSettingStringBudget(target, heavy));
      expect(error.message).toContain(`bytes (limit ${maxBytes})`);
      expect(error.details).toMatchObject({ actualBytes: heavy.length * 3 });
    });

    it('raises the ceiling for a declared content kind instead of hard-coding per key', () => {
      const json = text(settingKeys.privateReportsPacksJson, { contentKind: 'json' });
      const asText = text('private.test.sameText');
      const long = JSON.stringify(Array.from({ length: 2_000 }, (_, i) => `pack-${i}`));
      expect(long.length).toBeGreaterThan(settingValueBudget(asText).maxChars);

      expect(() => assertSettingStringBudget(asText, long)).toThrow(SettingsError);
      expect(() => assertSettingStringBudget(json, long)).not.toThrow();
      expect(settingContentKind(json)).toBe('json');
      expect(settingContentKind(asText)).toBe('text');
    });

    it('keeps the largest shipped default inside its own budget', () => {
      // The e-mail template registry serialises to ~20 KB: the reason `json` is a
      // kind and not the text budget with a comment.
      const templates = createSettingsRegistry(applicationSettings).requireDefinition(
        settingKeys.privateNotificationsTemplatesRegistryJson,
      );
      const stored = templates.visibility === 'secret' ? undefined : templates.defaultValue;
      expect(typeof stored).toBe('string');
      expect((stored as string).length).toBeGreaterThan(settingValueBudget(text()).maxChars);
      expect(() => validateSettingValue(templates, stored)).not.toThrow();
    });

    it('gives a PEM its own limit - a certificate chain is not a host name', () => {
      const pemKey = createSettingsRegistry(applicationSettings).requireDefinition(
        settingKeys.privateIntegrationsTeamsBotCertificatePem,
      );
      expect(settingContentKind(pemKey)).toBe('pem');
      expect(settingValueBudget(pemKey).maxChars).toBeGreaterThan(settingValueBudget(text()).maxChars);

      const chain = [
        '-----BEGIN CERTIFICATE-----',
        'M'.repeat(3_000),
        '-----END CERTIFICATE-----',
        '-----BEGIN PRIVATE KEY-----',
        'K'.repeat(2_000),
        '-----END PRIVATE KEY-----',
      ].join('\n');
      expect(() => validateSettingValue(pemKey, chain)).not.toThrow();

      const error = coded(() => validateSettingValue(pemKey, 'M'.repeat(40_000)));
      expect(error.code).toBe(settingsErrorCodes.valueTooLarge);
    });

    it('never echoes the refused value - it may be the credential', () => {
      const secret = definition({
        key: settingKeys.privateOpsAlertsTeamsWebhookUrl,
        visibility: 'secret',
        valueType: 'string',
      });
      const payload = `https://example.com/${'s'.repeat(9_000)}`;
      const error = coded(() => assertSettingStringBudget(secret, payload));
      expect(error.message).not.toContain('ssss');
      expect(JSON.stringify(error.details)).not.toContain('ssss');
      // Sizes are the actionable part, and they stay.
      expect(error.details).toMatchObject({ actualChars: payload.length });
    });
  });

  describe('number budget', () => {
    const numbers = (key = 'private.test.number') => definition({ key, valueType: 'number' });

    it('refuses non-finite numbers centrally, with no assertValue required', () => {
      const target = numbers();
      for (const value of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
        const error = coded(() => validateSettingValue(target, value));
        expect(error.code).toBe(settingsErrorCodes.valueTooLarge);
        expect(error.message).toContain('finite number');
      }
    });

    it('refuses what JavaScript can no longer represent exactly', () => {
      const target = numbers();
      expect(() => assertSettingNumberBudget(target, maximumSettingNumberMagnitude)).not.toThrow();
      expect(() =>
        assertSettingNumberBudget(target, maximumSettingNumberMagnitude + 1),
      ).toThrow(SettingsError);
      expect(() =>
        assertSettingNumberBudget(target, -(maximumSettingNumberMagnitude + 1)),
      ).toThrow(SettingsError);
    });

    it('lets a definition keep its own range check, and reports that one', () => {
      const bounded = definition({
        key: settingKeys.privateOpsThresholdsDiskWarnPercent,
        valueType: 'number',
        assertValue: (value) => {
          if (typeof value !== 'number' || value < 50) throw new Error('below 50');
        },
      });
      expect(() => validateSettingValue(bounded, 80)).not.toThrow();
      expect(() => validateSettingValue(bounded, 49)).toThrow('below 50');
      // The budget answers first for the shapes no definition can express.
      expect(() => validateSettingValue(bounded, Number.POSITIVE_INFINITY)).toThrow(SettingsError);
    });
  });

  it('leaves booleans alone', () => {
    const target = definition({ key: 'private.test.flag', valueType: 'boolean', defaultValue: false });
    expect(validateSettingValue(target, true)).toBe(true);
    expect(() => validateSettingValue(target, 'true')).toThrow(SettingsError);
  });
});

describe('registry-wide budget coverage (W3.89)', () => {
  const registry = createSettingsRegistry(applicationSettings);
  const kinds: readonly SettingContentKind[] = ['text', 'json', 'pem'];

  it('holds every key inside the central key budget', () => {
    const tooLong = registry.definitions.filter((entry) => entry.key.length > settingsKeyMaxLength);
    expect(tooLong.map((entry) => entry.key)).toEqual([]);
  });

  it('holds every shipped default inside its own budget', () => {
    const offenders = registry.definitions
      .filter((entry) => entry.visibility !== 'secret' && entry.defaultValue !== undefined)
      .filter((entry) => {
        try {
          // Narrowed by the `visibility !== 'secret'` filter above; a secret has no default.
          validateSettingValue(entry, (entry as { defaultValue?: unknown }).defaultValue);
          return false;
        } catch {
          return true;
        }
      })
      .map((entry) => entry.key);
    expect(offenders).toEqual([]);
  });

  it('accepts only known content kinds, and only on string definitions', () => {
    const bogus = registry.definitions.filter(
      (entry) => entry.contentKind !== undefined && !kinds.includes(entry.contentKind),
    );
    const onNonString = registry.definitions.filter(
      (entry) => entry.contentKind !== undefined && entry.contentKind !== 'text' && entry.valueType !== 'string',
    );
    expect(bogus.map((entry) => entry.key)).toEqual([]);
    expect(onNonString.map((entry) => entry.key)).toEqual([]);
    expect(Object.keys(settingValueBudgets).sort()).toEqual([...kinds].sort());
  });

  it('documents the two kinds that must never silently fall back to text', () => {
    // A JSON registry or a PEM above the text ceiling is refused, not truncated:
    // if a future definition needs more room it has to say so, which is the point.
    const json = registry.definitions.filter((entry) => settingContentKind(entry) === 'json');
    const pem = registry.definitions.filter((entry) => settingContentKind(entry) === 'pem');
    expect(json.map((entry) => entry.key).sort()).toEqual(
      [
        'private.auth.ouMappingOverridesJson',
        'private.changes.freezePeriods',
        'private.notifications.templates.registryJson',
        'private.reports.packsJson',
        'private.security.redaction.patternsJson',
        'private.ticket.approvals.requiredByServiceJson',
        'private.workflow.requiredFields.byServiceJson',
      ].sort(),
    );
    expect(pem.map((entry) => entry.key)).toEqual(['private.integrations.teams.botCertificatePem']);
  });
});
