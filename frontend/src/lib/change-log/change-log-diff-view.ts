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

/**
 * W3.18 (`BA-clog-02`): the empty path is the root of the value (a whole
 * snapshot replaced, `{}` <-> `[]`), and a blank cell reads as a rendering bug.
 *
 * W3.70 (`BA-clog-06`): the stored path is an RFC 6901 JSON Pointer, so the
 * reader has to undo the escaping before showing it — otherwise every row would
 * be prefixed with `/` and a key called `a.b` would look like the nested `a` →
 * `b`. Segments that need it are quoted (`a["b.c"]`) and array positions show as
 * `[0]`, so two rows that name different values never render identically. Legacy
 * dot paths are shown as they were written: their ambiguity is in the data, not
 * in the renderer.
 */
export function changeLogDiffPath(change: ChangeLogDiffChange): string {
  if (change.path.length === 0) {
    return "$";
  }
  if (!change.path.startsWith("/")) {
    return change.path;
  }
  return change.path
    .slice(1)
    .split("/")
    .map(unescapeToken)
    .map((token, index) => renderToken(token, index))
    .join("");
}

function unescapeToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

function renderToken(token: string, index: number): string {
  if (/^(?:0|[1-9][0-9]*)$/u.test(token)) {
    return `[${token}]`;
  }
  if (token.length === 0 || /[.\[\]"']/u.test(token)) {
    return `[${JSON.stringify(token)}]`;
  }
  return index === 0 ? token : `.${token}`;
}

export function changeLogDiffSides(change: ChangeLogDiffChange): {
  readonly before: ChangeLogDiffSide;
  readonly after: ChangeLogDiffSide;
} {
  return {
    before: { present: change.op !== "add", value: change.before },
    after: { present: change.op !== "remove", value: change.after },
  };
}
