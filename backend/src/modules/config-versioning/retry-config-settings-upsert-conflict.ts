import { Logger } from '@nestjs/common';
import { getRequestId } from '../../common/request-context/request-context.storage';
import { redactAndBoundLogText } from '../../common/logging/log-redaction';
import { ConfigSettingsUpsertConflictError } from './config-settings-upsert-conflict';

const logger = new Logger('ConfigVersionApply');

/**
 * The first transaction has fully rolled back by the time its promise rejects.
 * Retry the complete activation once so a concurrently committed AppSetting row
 * is visible to a fresh transaction. Do not retry any other failure, and let a
 * second collision surface with its per-key diagnostic.
 */
export async function retryConfigSettingsUpsertConflictOnce<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof ConfigSettingsUpsertConflictError)) {
      throw error;
    }

    const settingKey = redactAndBoundLogText(error.settingKey, 128).replace(/[\r\n\t]/g, ' ');
    logger.warn(
      `requestId=${getRequestId() ?? 'unavailable'} config_settings_key_conflict retry=1 ` +
        `settingKey=${settingKey} settingsLockAcquired=${error.settingsLockAcquired} ` +
        `settingsRevision=${error.settingsRevision.toString()}`,
    );
    return operation();
  }
}
