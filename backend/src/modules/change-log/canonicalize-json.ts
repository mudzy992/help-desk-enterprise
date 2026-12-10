import { compareCanonicalJsonStrings } from './canonical-json-order';
import type { JsonValue } from './change-log.types';

/**
 * The canonical form used by hash **versions 1–3**: object keys sorted with
 * `String.prototype.localeCompare`, i.e. with the runtime's collation.
 *
 * W3.81 (`BA-clog-17`): frozen, not fixed. Every row written before version 4
 * committed to this order through its diff digest, and re-verifying those rows under
 * a different order would report intact history as tampered. New rows use
 * {@link canonicalizeJsonStable}; this one stays as the rule those rows were written
 * under, and as the rule for modules whose digest is their own contract (audit log,
 * idempotency, outbox) until their own package version-on it.
 */
export function canonicalizeJson(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeJson(entry));
  }
  const record = value as { readonly [key: string]: JsonValue };
  return Object.fromEntries(
    Object.keys(record)
      .sort((left, right) => left.localeCompare(right))
      .map((key) => [key, canonicalizeJson(record[key])]),
  );
}

/**
 * W3.81 (`BA-clog-17`): the canonical form of a value, ordered by **code point**
 * (== UTF-8 byte order), with no locale and no ICU in the answer.
 *
 * Same shape as {@link canonicalizeJson} — objects sorted, arrays kept in order — and
 * the same recursion, which is safe because every writer bounds depth before calling
 * it (`assertChangeLogDiffBudget`, `W3.80`).
 */
export function canonicalizeJsonStable(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeJsonStable(entry));
  }
  const record = value as { readonly [key: string]: JsonValue };
  return Object.fromEntries(
    Object.keys(record)
      .sort(compareCanonicalJsonStrings)
      .map((key) => [key, canonicalizeJsonStable(record[key])]),
  );
}
