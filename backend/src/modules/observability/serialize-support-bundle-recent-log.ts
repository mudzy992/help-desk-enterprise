import {
  redactSensitiveExportText,
  redactSensitiveExportValue,
} from '../../common/logging/sensitive-export-redaction';
import type { RecentRequestLogEntry } from '../../common/request-context/recent-request-log.types';

/** Redacts request identifiers and free-text log fields before bundle JSONL serialization. */
export function serializeSupportBundleRecentLogLine(
  entry: RecentRequestLogEntry,
): string {
  const redactedEntry: RecentRequestLogEntry = {
    timestamp: entry.timestamp,
    level: entry.level,
    context: entry.context === null ? null : redactSensitiveExportText(entry.context),
    message: redactSensitiveExportText(entry.message),
    requestId:
      entry.requestId === null
        ? null
        : (redactSensitiveExportValue(entry.requestId, 'requestId') as string),
  };
  return `${JSON.stringify(redactedEntry)}\n`;
}
