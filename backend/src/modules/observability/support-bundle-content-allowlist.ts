import { settingKeys } from '../settings/setting-keys';
import type { SettingValue } from '../settings/settings.types';

/**
 * W9.18 AppSetting allowlist: only support-bundle policy and retention values
 * are read into the snapshot's `settings` object. The structural configuration
 * sections are serialized separately by the snapshot stream.
 */
export const supportBundleConfigSettingAllowlist = Object.freeze([
  settingKeys.privateObservabilityAuditRetentionDays,
  settingKeys.privateObservabilityRequestLogRetentionDays,
  settingKeys.privateObservabilitySupportBundleEnabled,
  settingKeys.privateObservabilitySupportBundleIncludeConfigSnapshot,
  settingKeys.privateObservabilitySupportBundleIncludeRecentLogs,
  settingKeys.privateObservabilitySupportBundleIncludeAuditExport,
  settingKeys.privateObservabilitySupportBundleRecentLogsMinutes,
] as const);

/**
 * Applies a second serialization-boundary check even when a caller accidentally
 * passes a wider settings object. Only the allowlisted AppSetting values enter
 * this `settings` object; structural snapshot sections use their own selectors.
 */
export function selectSupportBundleConfigSettings(
  settings: Readonly<Record<string, SettingValue>>,
): Readonly<Record<string, SettingValue>> {
  const selected: Record<string, SettingValue> = {};
  for (const key of supportBundleConfigSettingAllowlist) {
    if (Object.hasOwn(settings, key)) selected[key] = settings[key]!;
  }
  return selected;
}
