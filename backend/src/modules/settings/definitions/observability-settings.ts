import {
  defaultRequestLogRetentionDays,
  maxRequestLogRetentionDays,
} from '../../../common/request-context/request-context.constants';
import { definePrivateSetting } from '../registry/define-setting';
import { SettingsError } from '../settings.error';
import { settingKeys } from '../setting-keys';
import type { SettingDefinition, SettingValue } from '../settings.types';
import { settingCategoryIds } from '../setting-categories';

export const defaultObservabilityRequestLogRetentionDays =
  defaultRequestLogRetentionDays;
export const defaultSupportBundleRecentLogsMinutes = 60;
export const maxSupportBundleRecentLogsMinutes = 24 * 60;

export const observabilitySettings: readonly SettingDefinition[] = [
  definePrivateSetting({
    key: settingKeys.privateObservabilityRequestLogRetentionDays,
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'number',
    description: `How many days of persisted operational request logs to retain (1-${maxRequestLogRetentionDays})`,
    isRequired: true,
    defaultValue: defaultObservabilityRequestLogRetentionDays,
    assertValue: integerRange(1, maxRequestLogRetentionDays),
  }),
  definePrivateSetting({
    key: settingKeys.privateObservabilitySupportBundleEnabled,
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'boolean',
    description: 'Allow SuperAdmin to download a support bundle archive',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateObservabilitySupportBundleIncludeConfigSnapshot,
    requires: [
      {
        key: settingKeys.privateObservabilitySupportBundleEnabled,
        equals: true,
      },
    ],
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'boolean',
    description: 'Include the current config snapshot in the support bundle',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateObservabilitySupportBundleIncludeRecentLogs,
    requires: [
      {
        key: settingKeys.privateObservabilitySupportBundleEnabled,
        equals: true,
      },
    ],
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'boolean',
    description: 'Include recent in-process request logs in the support bundle',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateObservabilitySupportBundleIncludeAuditExport,
    requires: [
      {
        key: settingKeys.privateObservabilitySupportBundleEnabled,
        equals: true,
      },
    ],
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'boolean',
    description: 'Include the audit log export in the support bundle',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateObservabilitySupportBundleRecentLogsMinutes,
    categoryId: settingCategoryIds.privateObservability,
    valueType: 'number',
    description: `How many minutes of recent logs to include in the support bundle (1-${maxSupportBundleRecentLogsMinutes})`,
    isRequired: true,
    defaultValue: defaultSupportBundleRecentLogsMinutes,
    assertValue: integerRange(1, maxSupportBundleRecentLogsMinutes),
  }),
];

function integerRange(
  minimum: number,
  maximum: number,
): (value: SettingValue) => void {
  return (value) => {
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      throw new SettingsError(
        `Value must be an integer between ${minimum} and ${maximum}`,
      );
    }
  };
}
