import { canonicalizeJsonStable } from './canonicalize-json';
import { buildDeterministicDiff } from './build-deterministic-diff';
import { assertChangeLogDiffBudget } from './change-log-diff-budget';
import type {
  ChangeLogAction,
  ChangeLogDiffPayload,
  JsonValue,
} from './change-log.types';

export function buildChangeLogDiff(input: {
  readonly action: ChangeLogAction;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly before: JsonValue;
  readonly after: JsonValue;
}): ChangeLogDiffPayload {
  /*
    W3.80 (`BA-clog-16`): the budget runs **before** canonicalization, because
    canonicalization is the first thing that recurses over the value and would
    otherwise be the thing that fails (or never returns) on a bad one.
  */
  assertChangeLogDiffBudget({
    values: [
      { label: 'before', value: input.before },
      { label: 'after', value: input.after },
    ],
  });
  /*
    W3.81 (`BA-clog-17`): the stored snapshots are ordered by code point. The digest
    re-canonicalizes anyway, but a reader that shows `before`/`after` should see the
    same order the hash was taken over, not a different one that happens to hash the
    same.
  */
  const before = canonicalizeJsonStable(input.before);
  const after = canonicalizeJsonStable(input.after);
  return {
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    before,
    after,
    changes: buildDeterministicDiff(before, after),
  };
}
