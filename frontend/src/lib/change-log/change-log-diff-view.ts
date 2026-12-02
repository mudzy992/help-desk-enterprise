/**
 * W3.17 (`BA-clog-01`): what a change-log row says happened to one path.
 *
 * `op` is optional because rows written before the op model exist and cannot be
 * reinterpreted: their `null` means both "the path did not exist" and "the value
 * is null". For those rows both sides are shown; for new rows `add` has no
 * previous value and `remove` has no new one, and the view says so instead of
 * rendering a dash that looks exactly like an explicit `null`.
 */
export type ChangeLogDiffOperation = "add" | "remove" | "replace";

export type ChangeLogDiffChange = {
  readonly op?: ChangeLogDiffOperation;
  readonly path: string;
  readonly before?: unknown;
  readonly after?: unknown;
};

export type ChangeLogDiffSide = {
  readonly present: boolean;
  readonly value: unknown;
};

export function changeLogDiffSides(change: ChangeLogDiffChange): {
  readonly before: ChangeLogDiffSide;
  readonly after: ChangeLogDiffSide;
} {
  return {
    before: { present: change.op !== "add", value: change.before },
    after: { present: change.op !== "remove", value: change.after },
  };
}
