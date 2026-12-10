import { canonicalizeJson } from './canonicalize-json';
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
  const before = canonicalizeJson(input.before);
  const after = canonicalizeJson(input.after);
  return {
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    before,
    after,
    changes: buildDeterministicDiff(before, after),
  };
}
