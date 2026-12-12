import {
  addonSettingKey,
  installAddonCatalog,
} from '../addon-catalog';
import { definePrivateSetting } from '../registry/define-setting';
import type { SettingDefinition } from '../settings.types';
import { settingCategoryIds } from '../setting-categories';

export const addonSettings: readonly SettingDefinition[] =
  installAddonCatalog.map((item) =>
    definePrivateSetting({
      key: addonSettingKey(item.key),
      // W3.90 (`BA-settings-11`): switching an add-on on or off changes what the
      // whole screen offers, so every add-on key is pushed to subscribers.
      propagation: 'broadcast',
      categoryId: settingCategoryIds.privateAddons,
      valueType: 'boolean',
      description: item.description,
      isRequired: true,
      defaultValue: item.defaultEnabled,
    }),
  );
