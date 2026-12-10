import { ChangeLogError } from './change-log.error';
import { changeLogDiffLimits, changeLogErrorCodes } from './change-log.constants';

/**
 * W3.80 (`BA-clog-16`): the write side of the diff had no budget.
 *
 * `buildChangeLogDiff` canonicalizes its input and then diffs it, and both steps
 * recurse over whatever they were handed. TypeScript's `JsonValue` is a promise
 * about the *shape* of that value, not a runtime guarantee about it, so a caller
 * could pass a cyclic object, a `Date`, `NaN`, a `BigInt`, a 40 000-level nesting or
 * a 200 MB string and the first thing that noticed was the stack, the heap or the
 * column:
 *
 * - a cycle never terminates (the canonicalizer has no visited set);
 * - deep nesting costs call frames, so a legitimate value can look like a crash;
 * - `JSON.stringify` of `NaN`/`Infinity` silently writes `null`, which would store
 *   a state nobody wrote;
 * - a `Date` or an object with `toJSON` is serialized as something else than the
 *   diff computed, so `before`/`after` and `changes` could disagree *after* the
 *   row was written;
 * - an enormous value turns one audit row into a row no reader can page through,
 *   and `W3.76`'s storage budget into an alarm instead of a guard.
 *
 * This module is that guard, and it is deliberately the **first** thing that runs:
 * `buildChangeLogDiff` calls it before canonicalizing either snapshot, and
 * `recordChangeLog` calls it on the payload before redaction and before the chain
 * link — so a value that cannot be stored is refused before anything is written,
 * not truncated into a row that lies.
 *
 * The walk is **iterative** and keeps the ancestor chain of every container (the
 * same shape `readJsonValue` uses on the read side): a cycle is rejected instead of
 * exhausting the stack, a value that merely shares a child with another branch is
 * still legal JSON, and depth costs heap rather than call frames.
 */
export type ChangeLogJsonMeasurement = {
  /** Nesting depth; a scalar is 1, an object of scalars is 2. */
  readonly depth: number;
  /** Containers and scalars together. */
  readonly nodes: number;
  /** Longest single string value or object key, in UTF-16 code units. */
  readonly longestString: number;
  /**
   * The JSON size of the value in bytes, measured **without** building the string:
   * every scalar contributes its own serialized length (escaping included), every
   * key its quoted length plus separators, and every container its brackets.
   */
  readonly bytes: number;
};

type Ancestor = {
  readonly value: object;
  readonly parent: Ancestor | null;
};

type Frame = {
  readonly value: unknown;
  readonly path: string;
  readonly depth: number;
  readonly ancestors: Ancestor | null;
};

/** How much of a path a refusal quotes; a longer one is a payload, not a hint. */
const maximumQuotedPathLength = 160;

function childPath(parent: string, key: string, isIndex: boolean): string {
  if (parent.length >= maximumQuotedPathLength) {
    return parent;
  }
  const segment = isIndex ? `[${key}]` : `${parent.length === 0 ? '' : '.'}${key}`;
  return `${parent}${segment}`;
}

function rejectValue(label: string, path: string, reason: string): never {
  throw new ChangeLogError(
    changeLogErrorCodes.diffNotJson,
    `${label}${path.length === 0 ? '' : ` at ${path}`}: ${reason}`,
  );
}

function utf8Bytes(text: string): number {
  // `JSON.stringify` of a string is the string in quotes with its escapes, so its
  // byte length is exactly what the serialized value costs.
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

function rejectBudget(label: string, measured: string, limit: string, and: string): never {
  throw new ChangeLogError(
    changeLogErrorCodes.diffBudgetExceeded,
    `${label} exceeds the change-log diff budget: ${measured} (limit ${limit})${and}`,
  );
}

function measure(value: unknown, label: string): ChangeLogJsonMeasurement {
  const pending: Frame[] = [{ value, path: '', depth: 1, ancestors: null }];
  let depth = 0;
  let nodes = 0;
  let longestString = 0;
  let bytes = 0;

  while (pending.length > 0) {
    const frame = pending.pop();
    if (frame === undefined) {
      break;
    }
    const { value: current, path, ancestors } = frame;
    nodes += 1;
    depth = Math.max(depth, frame.depth);
    if (frame.depth > changeLogDiffLimits.maximumDepth) {
      rejectBudget(
        label,
        `${frame.depth} levels deep at ${path.length === 0 ? 'the root' : path}`,
        `${changeLogDiffLimits.maximumDepth} levels`,
        `; nothing was written`,
      );
    }
    if (nodes > changeLogDiffLimits.maximumNodes) {
      rejectBudget(
        label,
        `more than ${changeLogDiffLimits.maximumNodes} values`,
        `${changeLogDiffLimits.maximumNodes} values`,
        '; nothing was written',
      );
    }

    if (current === null) {
      bytes += 4;
      continue;
    }
    if (typeof current === 'string') {
      if (current.length > changeLogDiffLimits.maximumStringLength) {
        rejectBudget(
          label,
          `a ${current.length}-character string at ${path.length === 0 ? 'the root' : path}`,
          `${changeLogDiffLimits.maximumStringLength} characters`,
          '; nothing was written',
        );
      }
      longestString = Math.max(longestString, current.length);
      bytes += utf8Bytes(current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        rejectValue(label, path, 'a number is not finite');
      }
      bytes += Buffer.byteLength(String(current), 'utf8');
      continue;
    }
    if (typeof current === 'boolean') {
      bytes += current ? 4 : 5;
      continue;
    }
    if (typeof current !== 'object') {
      rejectValue(label, path, `a ${typeof current} is not a JSON value`);
    }
    if (current instanceof Date || !isPlainJsonContainer(current)) {
      rejectValue(label, path, 'an object is not a plain JSON object');
    }
    for (let ancestor = ancestors; ancestor !== null; ancestor = ancestor.parent) {
      if (ancestor.value === current) {
        rejectValue(label, path, 'the value contains itself');
      }
    }
    const next: Ancestor = { value: current as object, parent: ancestors };
    if (Array.isArray(current)) {
      bytes += 2 + Math.max(0, current.length - 1);
      for (let index = current.length - 1; index >= 0; index -= 1) {
        pending.push({
          value: current[index],
          path: childPath(path, String(index), true),
          depth: frame.depth + 1,
          ancestors: next,
        });
      }
      continue;
    }
    const record = current as { readonly [key: string]: unknown };
    const keys = Object.keys(record);
    bytes += 2 + Math.max(0, keys.length - 1);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index] as string;
      if (key.length > changeLogDiffLimits.maximumStringLength) {
        rejectBudget(
          label,
          `a ${key.length}-character key at ${path.length === 0 ? 'the root' : path}`,
          `${changeLogDiffLimits.maximumStringLength} characters`,
          '; nothing was written',
        );
      }
      longestString = Math.max(longestString, key.length);
      // Quotes and the colon are the key's own serialized overhead.
      bytes += utf8Bytes(key) + 2;
      pending.push({
        value: record[key],
        path: childPath(path, key, false),
        depth: frame.depth + 1,
        ancestors: next,
      });
    }
  }

  return { depth, nodes, longestString, bytes };
}

function isPlainJsonContainer(value: object): boolean {
  if (Array.isArray(value)) {
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Refuses a write whose snapshots cannot be stored, before anything is canonicalized
 * or written. The values are measured **together**: `before` and `after` are one
 * row, so a pair of legal snapshots that produce an illegal row is still refused.
 */
export function assertChangeLogDiffBudget(input: {
  readonly values: readonly { readonly label: string; readonly value: unknown }[];
}): ChangeLogJsonMeasurement {
  let depth = 0;
  let nodes = 0;
  let longestString = 0;
  let bytes = 0;
  for (const { label, value } of input.values) {
    const measured = measure(value, label);
    depth = Math.max(depth, measured.depth);
    nodes += measured.nodes;
    longestString = Math.max(longestString, measured.longestString);
    bytes += measured.bytes;
  }
  const labels = input.values.map((entry) => entry.label).join(' + ');
  if (nodes > changeLogDiffLimits.maximumNodes) {
    rejectBudget(
      labels,
      `${nodes} values`,
      `${changeLogDiffLimits.maximumNodes} values`,
      '; nothing was written',
    );
  }
  if (bytes > changeLogDiffLimits.maximumSerializedBytes) {
    rejectBudget(
      labels,
      `${bytes} bytes`,
      `${changeLogDiffLimits.maximumSerializedBytes} bytes`,
      '; nothing was written',
    );
  }
  return { depth, nodes, longestString, bytes };
}
