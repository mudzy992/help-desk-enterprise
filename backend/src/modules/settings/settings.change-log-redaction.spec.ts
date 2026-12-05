import { buildSettingChangeLogDiff } from './build-setting-change-log-diff';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { redactedSecretPlaceholder } from './settings.redaction';
import type { SettingDefinition } from './settings.types';

/*
  W3.20 (`BA-clog-04`): the audit asked for a test that walks the registry instead
  of the two secret settings somebody remembered. Every definition the registry
  marks `secret` goes through the real diff builder here, and the row must not
  contain the plaintext anywhere — not in `before`, not in `after`, not in
  `changes`, not in the serialized payload.
*/
describe('secret settings never reach the change log in plaintext (W3.20)', () => {
  const registry = createSettingsRegistry(applicationSettings);
  const secrets = registry.listByVisibility('secret');

  const plaintext = (key: string) => `plaintext-${key}-${'x'.repeat(8)}`;

  it('covers the registry rather than a hand-picked list', () => {
    // If this drops to zero the sweep below would pass vacuously.
    expect(secrets.length).toBeGreaterThan(0);
  });

  it.each(secrets.map((definition) => [definition.key, definition] as const))(
    'redacts %s in every part of the row',
    (key, definition) => {
      const secret = plaintext(key);
      const diff = buildSettingChangeLogDiff({
        definition,
        action: 'update',
        beforeValue: `${secret}-before`,
        afterValue: `${secret}-after`,
      });
      const serialized = JSON.stringify(diff);
      expect(serialized).not.toContain(secret);
      expect(diff.after).toMatchObject({ value: redactedSecretPlaceholder });
      expect(diff.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: '/value', after: redactedSecretPlaceholder }),
        ]),
      );
    },
  );

  it('redacts a create as well, where the row has no previous state', () => {
    const secretDefinition = secrets[0];
    const secret = plaintext(secretDefinition.key);
    const diff = buildSettingChangeLogDiff({
      definition: secretDefinition,
      action: 'create',
      beforeValue: undefined,
      afterValue: secret,
    });
    expect(JSON.stringify(diff)).not.toContain(secret);
    expect(diff.after).toMatchObject({ value: redactedSecretPlaceholder });
  });

  it('leaves a non-secret setting readable, so the log still says what changed', () => {
    const readable = registry
      .definitions.find((definition) => definition.visibility !== 'secret');
    expect(readable).toBeDefined();
    const diff = buildSettingChangeLogDiff({
      definition: readable as SettingDefinition,
      action: 'update',
      beforeValue: 'old-value',
      afterValue: 'new-value',
    });
    expect(JSON.stringify(diff)).toContain('new-value');
  });
});
