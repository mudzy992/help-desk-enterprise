import {
  currentChangeLogDiffVersion,
  type PersistedChangeLogDiff,
} from './change-log-diff-version';
import type { ChangeLogDiffPayload } from './change-log.types';

/**
 * W3.75 (`BA-clog-11`): the writer says which shape it wrote.
 *
 * The payload is rebuilt field by field instead of spread, so a key a caller put
 * into `diff` by accident cannot reach the column — the version is the writer's
 * statement, not the caller's. The JSON round-trip stays because it strips the
 * `undefined`s a spread can leak, but it now runs on values this function chose.
 *
 * The version is inside the payload, so it is part of the diff digest that the
 * chain commits to: rewriting a row's version breaks its hash like any other
 * edit.
 */
export function buildPersistedChangeLogDiff(diff: ChangeLogDiffPayload): PersistedChangeLogDiff {
  /*
    W3.77 (`BA-clog-13`): only `op` and `path` are stored. The values are not
    dropped — they are already in `before`/`after` at that exact path, and a
    second copy in `changes` costs the row the size of every changed value again.
  */
  const persisted = {
    version: currentChangeLogDiffVersion,
    action: diff.action,
    resourceType: diff.resourceType,
    resourceId: diff.resourceId,
    before: diff.before,
    after: diff.after,
    changes: diff.changes.map((entry) => ({ op: entry.op, path: entry.path })),
    ...(diff.redactedPaths === undefined ? {} : { redactedPaths: [...diff.redactedPaths] }),
  };
  return JSON.parse(JSON.stringify(persisted)) as PersistedChangeLogDiff;
}
