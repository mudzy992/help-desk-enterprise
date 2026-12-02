import type {
  changeLogActions,
  changeLogDiffOperations,
} from './change-log.constants';

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type ChangeLogAction =
  (typeof changeLogActions)[keyof typeof changeLogActions];

export type ChangeLogDiffOperation =
  (typeof changeLogDiffOperations)[keyof typeof changeLogDiffOperations];

/**
 * W3.17 (`BA-clog-01`): the operation carries the presence information, so a
 * `null` value is just a value. `add` has no `before`, `remove` has no `after` —
 * writing `before: null` for "the path did not exist" is what made
 * `{}` -> `{field: null}` invisible before this change.
 */
export type ChangeLogDiffAddition = {
  readonly op: 'add';
  readonly path: string;
  readonly after: JsonValue;
};

export type ChangeLogDiffRemoval = {
  readonly op: 'remove';
  readonly path: string;
  readonly before: JsonValue;
};

export type ChangeLogDiffReplacement = {
  readonly op: 'replace';
  readonly path: string;
  readonly before: JsonValue;
  readonly after: JsonValue;
};

export type ChangeLogDiffEntry =
  | ChangeLogDiffAddition
  | ChangeLogDiffRemoval
  | ChangeLogDiffReplacement;

export type ChangeLogDiffPayload = {
  readonly action: ChangeLogAction;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly before: JsonValue;
  readonly after: JsonValue;
  readonly changes: readonly ChangeLogDiffEntry[];
  /**
   * W3.20 (`BA-clog-04`): paths whose value the recorder replaced with
   * `[REDACTED]`. Present only when something was redacted, so an ordinary row
   * does not grow a field that is always empty.
   */
  readonly redactedPaths?: readonly string[];
};

export type RecordChangeLogInput = {
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly diff: ChangeLogDiffPayload;
  readonly actorUserId: string | null;
  readonly scopeOriginUnitId?: string;
  readonly scopeServiceId?: string;
};

export type ChangeLogPrismaClient = {
  readonly changeLog: {
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
  };
};
