import {
  defaultSupportBundleRecentLogsMinutes,
  maxSupportBundleRecentLogsMinutes,
} from '../settings/definitions/observability-settings';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import type { SupportBundleConfiguration } from './observability.types';

export function parseSupportBundleConfiguration(input: {
  readonly supportBundleEnabled: unknown;
  readonly includeConfigSnapshot: unknown;
  readonly includeRecentLogs: unknown;
  readonly includeAuditExport: unknown;
  readonly recentLogsMinutes: unknown;
}): SupportBundleConfiguration {
  if (
    typeof input.supportBundleEnabled !== 'boolean' ||
    typeof input.includeConfigSnapshot !== 'boolean' ||
    typeof input.includeRecentLogs !== 'boolean' ||
    typeof input.includeAuditExport !== 'boolean'
  ) {
    throw new ObservabilityError(observabilityErrorCodes.invalidConfiguration);
  }
  return {
    supportBundleEnabled: input.supportBundleEnabled,
    includeConfigSnapshot: input.includeConfigSnapshot,
    includeRecentLogs: input.includeRecentLogs,
    includeAuditExport: input.includeAuditExport,
    recentLogsMinutes: readBoundedPositiveInteger(
      input.recentLogsMinutes,
      defaultSupportBundleRecentLogsMinutes,
      maxSupportBundleRecentLogsMinutes,
    ),
  };
}

function readBoundedPositiveInteger(
  value: unknown,
  fallback: number,
  maximum: number,
): number {
  const resolved = typeof value === 'number' ? value : fallback;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > maximum) {
    throw new ObservabilityError(observabilityErrorCodes.invalidConfiguration);
  }
  return resolved;
}
