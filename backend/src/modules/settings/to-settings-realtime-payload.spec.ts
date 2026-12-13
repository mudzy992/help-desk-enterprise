import { applicationSettings } from './definitions/application-settings';
import { settingCategoryIds } from './setting-categories';
import { settingKeys } from './setting-keys';
import {
  shouldBroadcastSetting,
  toSettingsRealtimePayload,
} from './to-settings-realtime-payload';
import type { SettingDefinition } from './settings.types';

/** W3.90: the policy is the definition's, so the registry is the source here too. */
const definitionOf = (key: string): SettingDefinition => {
  const definition = applicationSettings.find((entry) => entry.key === key);
  if (definition === undefined) throw new Error(`unknown key ${key}`);
  return definition;
};

describe('settings realtime broadcast filter', () => {
  it('broadcasts session and notification settings without values', () => {
    expect(shouldBroadcastSetting(definitionOf(settingKeys.privateNotificationsEmailEnabled))).toBe(
      true,
    );
    expect(
      shouldBroadcastSetting(definitionOf(settingKeys.privateEdgeExtensionKillSwitchEnabled)),
    ).toBe(true);
    expect(shouldBroadcastSetting(definitionOf(settingKeys.privateAuthJwtSigningSecret))).toBe(
      true,
    );
    expect(shouldBroadcastSetting(definitionOf(settingKeys.privateSmtpPassword))).toBe(false);
    const payload = toSettingsRealtimePayload({
      key: settingKeys.privateAuthJwtSigningSecret,
      categoryId: settingCategoryIds.privateAuth,
      visibility: 'secret',
      description: 'JWT signing secret',
      isRequired: true,
      valueType: 'string',
      // W3.90: the policy travels with the definition, not with a file elsewhere.
      propagation: 'session',
    });
    expect(payload).toEqual({
      key: settingKeys.privateAuthJwtSigningSecret,
      visibility: 'secret',
      occurredAt: expect.any(String),
      invalidatesSession: true,
      // W3.57: a write names the request that caused it; a caller that has none
      // says so, instead of leaving the field out and letting a default imply it.
      requestId: null,
    });
    expect(JSON.stringify(payload)).not.toContain('value');

    // W3.57 (`BA-settings-07`): the id travels with the event, so a socket client
    // and the change log name the same operation.
    const correlated = toSettingsRealtimePayload(
      {
        key: settingKeys.privateAuthJwtSigningSecret,
        categoryId: settingCategoryIds.privateAuth,
        visibility: 'secret',
        description: 'JWT signing secret',
        isRequired: true,
        valueType: 'string',
        propagation: 'session',
      },
      'req-5d2',
    );
    expect(correlated?.requestId).toBe('req-5d2');
  });
});
