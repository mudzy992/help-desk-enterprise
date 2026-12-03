import { ConfigVersioningError } from './config-versioning.error';
import { createConfigVersionStaleError } from './config-version-stale';

/**
 * W3.27 (`BA-config-versioning-04`): the last line of defence.
 *
 * The activation lock and the status compare-and-set make a second ACTIVE row
 * unreachable through this module. The partial unique index
 * (`ConfigVersion_single_active`) still refuses it if something else - psql, a
 * future code path, a writer that forgot the lock - tries, and PostgreSQL reports
 * that as a unique-constraint violation (`P2002`, code 23505) in the middle of a
 * transaction that has already applied a snapshot. Translating it here keeps the
 * transaction rollback and turns the error into the same `CONFIG_STALE` the lock
 * path returns, instead of a 500 that tells the operator nothing.
 */
const uniqueViolationCodes = new Set(['P2002', '23505']);

export function isSingleActiveViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string' || !uniqueViolationCodes.has(code)) {
    return false;
  }
  const message = (error as { message?: unknown }).message;
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  return (
    (typeof message === 'string' && message.includes('ConfigVersion_single_active')) ||
    (typeof target === 'string' && target.includes('ConfigVersion_single_active')) ||
    (Array.isArray(target) && target.some((entry) => String(entry).includes('ConfigVersion_single_active')))
  );
}

export function mapActiveVersionConflict(error: unknown): unknown {
  if (!isSingleActiveViolation(error) || error instanceof ConfigVersioningError) {
    return error;
  }
  return createConfigVersionStaleError({
    version: null,
    expectedStatus: null,
    actualStatus: 'ACTIVE',
  });
}
