import {
  isSecretKey,
  redactedValue,
} from '../../common/redaction/sensitive-value-policy';
import {
  changeLogPathFromTokens,
  readChangeLogPathLeaf,
  readChangeLogPathTokens,
} from './change-log-path';
import type {
  ChangeLogDiffEntry,
  ChangeLogDiffPayload,
  JsonValue,
} from './change-log.types';

export const changeLogRedactedValue = redactedValue;

export type RedactedChangeLogDiff = {
  readonly diff: ChangeLogDiffPayload;
  /** Paths that were replaced, sorted. Names only — never the values. */
  readonly redactedPaths: readonly string[];
};

/**
 * W3.20 (`BA-clog-04`): the last line of defence before a change log row is
 * written.
 *
 * Domain builders already redact what they know about — settings hide secret
 * values, tickets hide confidential text by configuration — but the recorder
 * accepted any JSON. A caller that snapshotted a row containing `password`,
 * `apiKey` or `sessionToken` persisted the secret **three times** in the row
 * (before, after and each `changes` entry), and there was no registry, no marker
 * and no test that noticed.
 *
 * Redaction happens here rather than being refused: refusing would make a
 * legitimate business mutation fail because one of its fields is sensitive,
 * which trades a data-minimisation problem for an availability one. The row keeps
 * its shape and its meaning — the value becomes `[REDACTED]` and the path is
 * recorded in `redactedPaths`, so a reader can see *that* a secret changed
 * without seeing it.
 *
 * The secret vocabulary is shared with the audit log
 * (`common/redaction/sensitive-value-policy.ts`); two lists in one product drift
 * apart.
 */
export function redactChangeLogDiff(
  diff: ChangeLogDiffPayload,
): RedactedChangeLogDiff {
  const redacted: string[] = [];
  const before = redactValue(diff.before, [], redacted);
  const after = redactValue(diff.after, [], redacted);
  const changes = diff.changes.map((entry) =>
    redactEntry(entry, redacted),
  );
  const redactedPaths = [...new Set(redacted)].sort((left, right) =>
    left.localeCompare(right),
  );
  return {
    diff: {
      ...diff,
      before,
      after,
      changes,
      ...(redactedPaths.length === 0 ? {} : { redactedPaths }),
    },
    redactedPaths,
  };
}

function redactEntry(
  entry: ChangeLogDiffEntry,
  redacted: string[],
): ChangeLogDiffEntry {
  /*
    The entry names the changed path, so its last token is the key whose
    sensitivity decides the value — the same rule the snapshots follow.

    W3.70 (`BA-clog-06`): the token is read from the JSON Pointer, not from a dot
    split. A key called `token.value` used to be split into `token` and `value`,
    so neither half matched the catalogue and the secret was stored; now the whole
    literal key is tested and it matches.
  */
  const segments = readChangeLogPathTokens(entry.path);
  if (isSecretKey(readChangeLogPathLeaf(entry.path))) {
    redacted.push(entry.path);
    if (entry.op === 'add') {
      return { ...entry, after: changeLogRedactedValue };
    }
    if (entry.op === 'remove') {
      return { ...entry, before: changeLogRedactedValue };
    }
    return {
      ...entry,
      before: changeLogRedactedValue,
      after: changeLogRedactedValue,
    };
  }
  if (entry.op === 'add') {
    return { ...entry, after: redactValue(entry.after, segments, redacted) };
  }
  if (entry.op === 'remove') {
    return { ...entry, before: redactValue(entry.before, segments, redacted) };
  }
  return {
    ...entry,
    before: redactValue(entry.before, segments, redacted),
    after: redactValue(entry.after, segments, redacted),
  };
}

function redactValue(
  value: JsonValue,
  path: readonly string[],
  redacted: string[],
): JsonValue {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      redactValue(entry, [...path, String(index)], redacted),
    );
  }
  const record = value as { readonly [key: string]: JsonValue };
  return Object.fromEntries(
    Object.keys(record).map((key) => {
      const nextPath = [...path, key];
      if (isSecretKey(key)) {
        // `redactedPaths` speaks the same pointer language as `changes[].path`.
        redacted.push(changeLogPathFromTokens(nextPath));
        return [key, changeLogRedactedValue];
      }
      return [key, redactValue(record[key], nextPath, redacted)];
    }),
  );
}
