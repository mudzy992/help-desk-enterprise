import {
  changeLogActions,
  changeLogErrorCodes,
} from './change-log.constants';
import { ChangeLogError } from './change-log.error';
import type { JsonValue, RecordChangeLogInput } from './change-log.types';
import { readChangeLogDiffEntry } from './read-change-log-diff-entry';
import { requireChangeReason } from './require-change-reason';

const allowedActions: readonly string[] = Object.values(changeLogActions);

/**
 * W3.19 (`BA-clog-03`): the recorder enforces the invariants it declares.
 *
 * `recordChangeLog` used to do nothing but `changeLog.create`, so a caller could
 * write a row whose `entityType`/`entityId` disagree with its own
 * `diff.resourceType`/`resourceId`, whose action is not a known one, whose reason
 * is blank, or whose `changes` are not the op entries the type promises. Every
 * reader then had to defend against data the writer should never have produced.
 *
 * The checks here are the ones that are true of every legitimate write in this
 * codebase — verified by running the whole suite against them — not a wish list.
 * Two candidates were deliberately **not** enforced (see the implementation doc):
 *
 * - "create has an empty `before`" is false here: routing stores the resolution
 *   before and after the rule existed, and settings store the setting *state*
 *   (a created key with no value still has a key and a visibility);
 * - "update has non-empty `changes`" is false here: an idempotent update is a
 *   real operation, and refusing to log it would turn a no-op write into an
 *   error. What is enforced is that the side the action talks about exists.
 */
export function assertChangeLogInvariants(
  input: RecordChangeLogInput,
): RecordChangeLogInput {
  const reason = requireChangeReason(input.reason);
  const entityType = requireSubject(input.entityType, 'entityType');
  const entityId = requireSubject(input.entityId, 'entityId');
  const diff = input.diff as RecordChangeLogInput['diff'] | null | undefined;
  if (diff === null || typeof diff !== 'object') {
    throw invalidDiff(entityType, 'diff is not an object');
  }
  if (!allowedActions.includes(diff.action)) {
    throw new ChangeLogError(
      changeLogErrorCodes.actionInvalid,
      `${diff.action} is not one of ${allowedActions.join(', ')}`,
    );
  }
  if (diff.resourceType !== entityType || diff.resourceId !== entityId) {
    throw new ChangeLogError(
      changeLogErrorCodes.resourceMismatch,
      `row ${entityType}/${entityId} describes ${diff.resourceType}/${diff.resourceId}`,
    );
  }
  assertJsonValue(diff.before, entityType);
  assertJsonValue(diff.after, entityType);
  if (!Array.isArray(diff.changes)) {
    throw invalidDiff(entityType, 'changes is not an array');
  }
  for (const entry of diff.changes) {
    // At write time every entry must carry its operation: a legacy-shaped
    // `{path, before, after}` would be read back as `replace` and silently lose
    // the distinction between "missing" and "null" (`BA-clog-01`).
    if (
      (entry as { readonly op?: unknown }).op === undefined ||
      readChangeLogDiffEntry(entry) === null
    ) {
      throw invalidDiff(entityType, 'an entry does not match its operation');
    }
  }
  assertActionMatchesDiff(diff.action, diff.before, diff.after, entityType);
  return { ...input, reason, entityType, entityId };
}

function requireSubject(value: string, field: string): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (normalized.length === 0) {
    throw new ChangeLogError(
      changeLogErrorCodes.subjectRequired,
      `${field} is empty`,
    );
  }
  return normalized;
}

function assertJsonValue(value: JsonValue, entityType: string): void {
  if (value === undefined) {
    throw invalidDiff(entityType, 'a snapshot is undefined');
  }
  try {
    JSON.stringify(value);
  } catch {
    throw invalidDiff(entityType, 'a snapshot is not JSON-serialisable');
  }
}

/**
 * A `create` must say what exists afterwards and a `delete` what existed before;
 * an `update` describes a resource that exists on both sides. The emptiness of
 * the *other* side is a domain decision, not a rule — see the module comment.
 */
function assertActionMatchesDiff(
  action: string,
  before: JsonValue,
  after: JsonValue,
  entityType: string,
): void {
  if (action === changeLogActions.create && isEmpty(after)) {
    throw contradiction(entityType, 'create has an empty after');
  }
  if (action === changeLogActions.delete && isEmpty(before)) {
    throw contradiction(entityType, 'delete has an empty before');
  }
  if (
    action === changeLogActions.update &&
    (isEmpty(before) || isEmpty(after))
  ) {
    throw contradiction(entityType, 'update has an empty snapshot');
  }
}

function isEmpty(value: JsonValue): boolean {
  if (value === null) {
    return true;
  }
  if (typeof value === 'object') {
    return Object.keys(value as object).length === 0;
  }
  return false;
}

function invalidDiff(entityType: string, detail: string): ChangeLogError {
  return new ChangeLogError(
    changeLogErrorCodes.diffInvalid,
    `${entityType}: ${detail}`,
  );
}

function contradiction(entityType: string, detail: string): ChangeLogError {
  return new ChangeLogError(
    changeLogErrorCodes.diffContradictsAction,
    `${entityType}: ${detail}`,
  );
}
