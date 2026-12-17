import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';

/**
 * A duplicate AppSetting.key surfaced while applying a snapshot. The transaction
 * must be rolled back before the activation can be retried; keeping this marker
 * distinct from other P2002 errors prevents retrying unrelated unique violations.
 */
export class ConfigSettingsUpsertConflictError extends ConfigVersioningError {
  constructor(
    readonly settingKey: string,
    readonly settingsLockAcquired: boolean,
    readonly settingsRevision: bigint,
    readonly originalError: unknown,
  ) {
    super(configVersioningErrorCodes.applyFailed);
    this.name = 'ConfigSettingsUpsertConflictError';
  }
}

/** Only retry a violation of AppSetting.key, never an unrelated unique index. */
export function isAppSettingKeyUniqueViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;

  const record = error as {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly meta?: { readonly target?: unknown };
  };
  if (record.code !== 'P2002' && record.code !== '23505') return false;

  const target = record.meta?.target;
  if (typeof target === 'string') {
    return target === 'key' || target.includes('AppSetting_key_key');
  }
  if (Array.isArray(target)) {
    return target.length === 1 &&
      (target[0] === 'key' || String(target[0]).includes('AppSetting_key_key'));
  }
  return typeof record.message === 'string' &&
    record.message.includes('AppSetting_key_key');
}
