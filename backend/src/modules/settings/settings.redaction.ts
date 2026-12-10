import { redactedValue } from '../../common/redaction/sensitive-value-policy';
import type { SettingVisibility } from './settings.types';

/**
 * W3.20 (`BA-clog-04`) owns the vocabulary; settings must not spell the marker a
 * second time, because a reader compares what this module *wrote* with what it
 * *read back*, and two literals would eventually disagree.
 */
export const redactedSecretPlaceholder = redactedValue;

/**
 * W3.56 (`BA-settings-06`): the placeholder a read hands out is **not a value**.
 * Anywhere it is accepted for writing, a client that faithfully echoes the
 * registry replaces a working credential with `[REDACTED]` and the change log
 * (correctly redacted) cannot show what was lost.
 */
export function isReservedSettingValue(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.trim() === redactedSecretPlaceholder
  );
}

export function redactIfSecret(
  visibility: SettingVisibility,
  value: unknown,
): unknown {
  if (visibility === 'secret') {
    return redactedSecretPlaceholder;
  }
  return value;
}
