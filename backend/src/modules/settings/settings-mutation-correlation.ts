import { randomUUID } from 'node:crypto';
import { getRequestId } from '../../common/request-context/request-context.storage';
import { sanitizeRequestId } from '../../common/request-context/request-id.policy';
import { createSettingRequestIdInvalidError } from './settings.error';
import type { SettingsWriteSource } from './settings.types';

/**
 * W3.57 (`BA-settings-07`): what connects a configuration change to the thing
 * that caused it.
 *
 * The change log has carried `requestId` since `W3.78` (`BA-clog-14`) — but the
 * settings module never named one. An HTTP save picked it up from the ambient
 * request store by accident, a `clear` inherited the same accident, and every
 * write that was **not** an HTTP request had none at all: the install wizard, the
 * setup checklist, the rerun CLI and `apply-settings` wrote rows whose
 * `requestId` was `null`. Two consequences, both real:
 *
 * - a settings row could not be joined to the access-log line, the WAF/gateway
 *   trace or the SuperAdmin bypass record that produced it;
 * - a pack of ten keys written by one CLI run looked like ten unrelated changes,
 *   because nothing said "one operation".
 *
 * The rule now is one id per operation, resolved **once**, used by every row the
 * operation writes and by every realtime event it emits:
 *
 * 1. an explicit id (a job that knows its own correlation), else
 * 2. the ambient `x-request-id` of the HTTP request, else
 * 3. a minted `settings-<kind>:<uuid>` — never `null`, because "no id" is the
 *    answer that made the finding possible.
 *
 * An explicit id that the shared policy would not accept is a **refused** write,
 * not a substituted one: a caller that names an id wants *that* id, and quietly
 * writing a different one would mean the row it looks for does not exist.
 */
export const settingsCorrelationKinds = {
  /** An HTTP request: the ambient id wins. */
  request: 'request',
  install: 'install',
  cli: 'cli',
  system: 'system',
} as const;

export type SettingsCorrelationKind =
  (typeof settingsCorrelationKinds)[keyof typeof settingsCorrelationKinds];

export type SettingsRequestIdInput = {
  readonly requestId?: string | null;
  /** Used only when no id can be read from the caller or the ambient store. */
  readonly kind?: SettingsCorrelationKind;
};

/** One id for one operation, in the shape the shared policy accepts (W1.6). */
export function newSettingsCorrelationId(
  kind: SettingsCorrelationKind = settingsCorrelationKinds.system,
): string {
  return `settings-${kind}:${randomUUID()}`;
}

export function resolveSettingsRequestId(
  input: SettingsRequestIdInput = {},
): string {
  if (input.requestId !== undefined && input.requestId !== null) {
    const named = sanitizeRequestId(input.requestId);
    if (named === null) {
      throw createSettingRequestIdInvalidError(input.requestId);
    }
    return named;
  }
  const ambient = sanitizeRequestId(getRequestId());
  if (ambient !== null) {
    return ambient;
  }
  return newSettingsCorrelationId(
    input.kind ?? settingsCorrelationKinds.request,
  );
}

/** The kind a caller's `source` implies, so a minted id names its writer. */
export function toSettingsCorrelationKind(
  source: SettingsWriteSource,
): SettingsCorrelationKind {
  if (source === 'install') return settingsCorrelationKinds.install;
  if (source === 'system') return settingsCorrelationKinds.system;
  return settingsCorrelationKinds.request;
}

/**
 * W3.58 (`BA-settings-08`): the id of one logical configuration change.
 *
 * A dependency reset turns one administrator action into several rows — the entry
 * for the setting that was switched off, and one entry per dependent that was
 * reset. `requestId` cannot group them reliably (two saves may share a request,
 * and a job may have none), so the operation names itself: the parent and every
 * child carry the same `batchId`, and the parent's own row id is what the children
 * name as their `causationId`.
 */
export function newSettingsBatchId(): string {
  return `settings-batch:${randomUUID()}`;
}
