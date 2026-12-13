import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { securityCriticalSettingKeys } from './settings-critical-keys';
import { settingCategoryIds } from './setting-categories';
import { settingKeys } from './setting-keys';
import { SettingsError } from './settings.error';
import {
  definitionBroadcasts,
  definitionInvalidatesSession,
  definitionPropagation,
  isSettingPropagation,
  propagationRequiresDeclaration,
} from './settings-propagation';
import { toSettingsRealtimePayload } from './to-settings-realtime-payload';
import type { SettingDefinition, SettingPropagation } from './settings.types';

/**
 * W3.90 (`BA-settings-11`): the realtime classification used to be a prefix
 * allowlist in a second file. A new `private.notifications.*` definition was
 * therefore silent by accident: it compiled, it started, it saved, and the open
 * socket kept the old value. These tests pin the replacement - the policy is the
 * definition's, and a missing one fails the registry build.
 */
const definitionOf = (key: string): SettingDefinition => {
  const found = applicationSettings.find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`unknown key ${key}`);
  return found;
};

const declared = (overrides: Partial<SettingDefinition> & Pick<SettingDefinition, 'key'>) =>
  ({
    description: 'test setting',
    categoryId: settingCategoryIds.privateObservability,
    isRequired: false,
    valueType: 'boolean',
    visibility: 'private',
    ...overrides,
  }) as SettingDefinition;

const registryError = (definitions: readonly SettingDefinition[]): SettingsError => {
  try {
    createSettingsRegistry(definitions);
  } catch (error) {
    if (error instanceof SettingsError) return error;
    throw error;
  }
  throw new Error('expected the registry to refuse the definition');
};

describe('setting propagation policy (W3.90)', () => {
  describe('resolution', () => {
    it('reads the declaration, and derives only the public default', () => {
      expect(
        definitionPropagation({
          visibility: 'public',
          propagation: undefined,
        }),
      ).toBe('broadcast');
      expect(
        definitionPropagation({
          visibility: 'private',
          propagation: undefined,
        }),
      ).toBe('silent');
      expect(
        definitionPropagation({
          visibility: 'private',
          propagation: 'broadcast',
        }),
      ).toBe('broadcast');
      expect(
        definitionPropagation({
          visibility: 'private',
          propagation: 'session',
        }),
      ).toBe('session');
      // An explicit `silent` on a watched family is a decision, not an omission.
      expect(
        definitionPropagation({
          visibility: 'private',
          propagation: 'silent',
        }),
      ).toBe('silent');
    });

    it('exposes the three policies as one closed set', () => {
      expect(isSettingPropagation('broadcast')).toBe(true);
      expect(isSettingPropagation('session')).toBe(true);
      expect(isSettingPropagation('silent')).toBe(true);
      expect(isSettingPropagation('broadcast+session')).toBe(false);
      expect(isSettingPropagation(undefined)).toBe(false);
    });

    it('answers the two questions the bridge asks separately', () => {
      const broadcast = definitionOf(settingKeys.privateNotificationsEmailEnabled);
      const session = definitionOf(settingKeys.privateAuthJwtSigningSecret);
      const silent = definitionOf(settingKeys.privateSmtpPassword);

      expect(definitionBroadcasts(broadcast)).toBe(true);
      expect(definitionInvalidatesSession(broadcast)).toBe(false);
      expect(definitionInvalidatesSession(session)).toBe(true);
      expect(definitionBroadcasts(silent)).toBe(false);
    });
  });

  describe('the guarded families', () => {
    it('refuses a new watched key that declares no policy, and names it', () => {
      const error = registryError([
        declared({
          key: 'private.notifications.somethingNew',
          categoryId: settingCategoryIds.privateNotifications,
        }),
      ]);
      expect(error.message).toContain('private.notifications.somethingNew');
      expect(error.message).toContain('propagation');
    });

    it('covers the same families the old prefix allowlist covered', () => {
      for (const key of [
        'private.notifications.email.enabled',
        'private.edgeExtension.killSwitchEnabled',
        'private.addons.email',
        'private.readOnlyMode.enabled',
        'private.auth.mode',
        'private.auth.jwtSigningSecret',
        'private.install.completedAt',
      ]) {
        expect(propagationRequiresDeclaration(key)).toBe(true);
      }
      // A ticket setting nobody watches live still needs no declaration.
      expect(propagationRequiresDeclaration(settingKeys.privateProblemsNumberPrefix)).toBe(false);
      expect(propagationRequiresDeclaration(settingKeys.privateSmtpHost)).toBe(false);
    });

    it('refuses a declaration it does not know instead of inventing a fourth policy', () => {
      const error = registryError([
        declared({ key: 'private.test.unknownPolicy', propagation: 'sometimes' as SettingPropagation }),
      ]);
      expect(error.message).toContain('unknown propagation policy');
    });

    it('refuses a public setting that declares silence or session invalidation', () => {
      expect(
        registryError([
          declared({ key: 'public.branding.appName', visibility: 'public', propagation: 'silent' }),
        ]).message,
      ).toContain('cannot declare a silent propagation policy');
      expect(
        registryError([
          declared({ key: 'public.branding.accent', visibility: 'public', propagation: 'session' }),
        ]).message,
      ).toContain('cannot invalidate sessions');
    });

    it('refuses a freshRead flag that is not a boolean', () => {
      const error = registryError([
        declared({ key: 'private.test.fresh', freshRead: 'yes' as unknown as boolean }),
      ]);
      expect(error.message).toContain('freshRead');
    });
  });

  describe('registry coverage', () => {
    const broadcasting = applicationSettings.filter((entry) => definitionBroadcasts(entry));

    it('resolves a policy for every definition', () => {
      const unresolved = applicationSettings.filter(
        (entry) => !['broadcast', 'session', 'silent'].includes(definitionPropagation(entry)),
      );
      expect(unresolved.map((entry) => entry.key)).toEqual([]);
    });

    it('broadcasts the public surface and the watched families, not everything', () => {
      // 13 public + 65 declared: the same 78 the prefix list produced, now asserted
      // from metadata.
      expect(broadcasting).toHaveLength(78);
      expect(broadcasting.filter((entry) => entry.visibility === 'public')).toHaveLength(13);
      const families = new Set(broadcasting.map((entry) => entry.categoryId));
      expect([...families].sort()).toEqual(
        [
          'private.addons',
          'private.auth',
          'private.edgeExtension',
          'private.install',
          'private.notifications',
          'private.readOnlyMode',
          'public.branding',
          'public.maintenance',
        ].sort(),
      );
    });

    it('marks exactly the auth keys as session-invalidating', () => {
      const session = applicationSettings
        .filter((entry) => definitionInvalidatesSession(entry))
        .map((entry) => entry.key)
        .sort();
      expect(session).toEqual(
        [settingKeys.privateAuthJwtSigningSecret, settingKeys.privateAuthMode].sort(),
      );
    });

    it('keeps the fresh-read list and the metadata in step', () => {
      const declaredFresh = applicationSettings
        .filter((entry) => entry.freshRead === true)
        .map((entry) => entry.key)
        .sort();
      expect(declaredFresh).toEqual([...securityCriticalSettingKeys].sort());
      // Read freshness and broadcast are separate axes. A key that is enforced but
      // not watched live (the CAPTCHA pair) stays read fresh on every instance and
      // stays silent on sockets - unchanged by this package. A key in a *watched*
      // family, though, must be both: it is enforced **and** shown to the admin.
      for (const entry of applicationSettings.filter((item) => item.freshRead === true)) {
        if (propagationRequiresDeclaration(entry.key)) {
          expect(definitionBroadcasts(entry)).toBe(true);
        }
      }
    });

    it('never sends a value - only the fact and the policy', () => {
      for (const entry of broadcasting) {
        const payload = toSettingsRealtimePayload(entry);
        expect(payload).not.toBeNull();
        expect(Object.keys(payload!).sort()).toEqual([
          'invalidatesSession',
          'key',
          'occurredAt',
          'requestId',
          'visibility',
        ]);
      }
      expect(toSettingsRealtimePayload(definitionOf(settingKeys.privateSmtpPassword))).toBeNull();
    });
  });
});
