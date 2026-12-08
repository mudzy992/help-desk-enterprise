import type { ChangeLogActorSnapshotClient } from './change-log-actor';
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

/**
 * W3.77 (`BA-clog-13`): a persisted `changes` entry keeps the path and the
 * operation; the two sides are resolved from the row's own snapshots. Stored
 * once, read as often as needed.
 */
export type ChangeLogCompactDiffEntry = {
  readonly op: ChangeLogDiffOperation;
  readonly path: string;
};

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
  /**
   * W3.78 (`BA-clog-14`): the correlation the row commits to. `requestId` defaults
   * to the ambient one (`getRequestId()`); `causationId` and `idempotencyKey` are
   * named by the caller that knows them — a cascade or a retry.
   */
  readonly requestId?: string | null;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
};

/**
 * W3.72 (`BA-clog-08`): the row this module writes is a chain link, so the client
 * must also be able to read the current head of the partition and to take the
 * transaction-scoped advisory lock that keeps two writers from forking it.
 *
 * The shape stays structural and narrow on purpose: the recorder is called from
 * more than fifty places, and the contract is "the three operations a link
 * needs", not "a Prisma client".
 */
export type ChangeLogPrismaClient = {
  /**
   * W3.73 (`BA-clog-09`): the recorder reads the actor's name once, at write
   * time, inside the same transaction. Optional because a double only has to
   * model what it exercises — a missing delegate means "no label captured",
   * which is a state the column already has to represent.
   */
  readonly user?: ChangeLogActorSnapshotClient['user'];
  readonly changeLog: {
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
    findFirst: (args: {
      readonly where: Record<string, unknown>;
      readonly orderBy: readonly Record<string, 'asc' | 'desc'>[];
      readonly select: Record<string, true>;
    }) => Promise<{ readonly createdAt: Date; readonly hash: string | null } | null>;
  };
  readonly $executeRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<number>;
  /**
   * W3.78 (`BA-clog-14`): the sequence is taken from the database, so the reader
   * must be able to ask it. Optional for the same reason as `user`: a double only
   * models what it exercises, and a link built without a sequence is still a link.
   */
  readonly $queryRaw?: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<readonly unknown[]>;
};
