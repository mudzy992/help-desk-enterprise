import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { appendCliCommandAudit } from './cli-operator-audit';
import {
  assertCliManifestDigest,
  canonicalizeCliManifest,
  computeCliManifestDigest,
  type CliManifestJsonValue,
} from './cli-manifest-digest';
import { cliCommandVersionFor } from './cli-command-manifest';
import { cliEnvironments, type CliEnvironment } from './cli-target';

const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const targetFingerprintPattern = /^[a-f0-9]{12}$/u;
const cursorKeyPattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const cursorSensitiveKeyPattern = /(?:password|passwd|secret|token|credential|authorization|email|phone|actor|operator|connection|dsn|url|raw|payload|manifest)/iu;
const emailValuePattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu;
const connectionUrlPattern = /\b(?:postgres(?:ql)?|redis|mysql):\/\//iu;
const maxPgInteger = 2_147_483_647;

export const cliOperationCheckpointLimits = Object.freeze({
  defaultLeaseDurationMs: 5 * 60 * 1_000,
  maxLeaseDurationMs: 15 * 60 * 1_000,
  minimumLeaseDurationMs: 1_000,
  defaultTransactionTimeoutMs: 60_000,
  maxCursorAndCountsBytes: 8 * 1024,
  maxJsonDepth: 8,
  maxJsonKeys: 128,
  maxCursorStringLength: 256,
});

export type CliOperationAuditMode = 'apply' | 'test-only';

export type CliOperationIdentity = Readonly<{
  readonly operationId: string;
  readonly command: string;
  readonly commandVersion: number;
  readonly target: Readonly<{ environment: CliEnvironment; fingerprint: string }>;
  readonly inputManifestDigest: string;
}>;

export type CliOperationAuditContext = Readonly<{
  readonly mode?: CliOperationAuditMode;
  readonly operatorUserId: string | null;
  readonly reason: string;
  readonly confirmation?: string | null;
}>;

export type CliOperationCheckpointSnapshot = Readonly<{
  readonly operationId: string;
  readonly command: string;
  readonly commandVersion: number;
  readonly environment: CliEnvironment;
  readonly targetFingerprint: string;
  readonly inputManifestDigest: string;
  readonly stateManifestDigest: string;
  readonly status: 'RUNNING' | 'CHECKPOINTED' | 'COMPLETED' | 'FAILED';
  readonly checkpointSequence: number;
  readonly cursor: Readonly<Record<string, CliManifestJsonValue>>;
  readonly progress: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly attempts: number;
  readonly failureCode: string | null;
}>;

/** A command may scope its state manifest to the durable continuation boundary. */
export type CliOperationStateBoundary = Pick<
  CliOperationCheckpointSnapshot,
  'checkpointSequence' | 'cursor' | 'progress' | 'counts'
>;

export type CliOperationStateManifestReader = (
  transaction: Prisma.TransactionClient,
  boundary: CliOperationStateBoundary,
) => Promise<unknown>;

export type CliOperationLease = Readonly<{
  readonly identity: CliOperationIdentity;
  readonly snapshot: CliOperationCheckpointSnapshot;
  readonly leaseToken: string;
  readonly leaseDurationMs: number;
  readonly transactionTimeoutMs: number;
  /** Reconstructed from the command's versioned domain code after a process restart. */
  readonly readCurrentStateManifest: CliOperationStateManifestReader;
  readonly audit: CliOperationAuditContext & Readonly<{ mode: CliOperationAuditMode }>;
}>;

export type CliOperationClaimResult =
  | Readonly<{ kind: 'claimed'; lease: CliOperationLease }>
  | Readonly<{ kind: 'completed'; snapshot: CliOperationCheckpointSnapshot }>;

export type CliOperationChunkUpdate<Result> = Readonly<{
  /** Bounded, command-versioned, non-sensitive keyset/cursor state; never raw input. */
  readonly cursor: unknown;
  /** Monotone aggregate progress, persisted as a signed PostgreSQL INTEGER. */
  readonly progress: number;
  /** Cumulative aggregate counts. Omitted prior keys retain their last value. */
  readonly counts?: Readonly<Record<string, number>>;
  readonly result: Result;
}>;

export type CliOperationCompletion<Result> = Readonly<{
  readonly counts?: Readonly<Record<string, number>>;
  readonly result: Result;
}>;

export class CliOperationCheckpointError extends Error {
  constructor(readonly code:
    | 'CLI_CHECKPOINT_INPUT_INVALID'
    | 'CLI_CHECKPOINT_OPERATION_ID_INVALID'
    | 'CLI_CHECKPOINT_COMMAND_NOT_REGISTERED'
    | 'CLI_CHECKPOINT_COMMAND_VERSION_MISMATCH'
    | 'CLI_CHECKPOINT_TARGET_INVALID'
    | 'CLI_CHECKPOINT_INPUT_DIGEST_INVALID'
    | 'CLI_CHECKPOINT_STATE_DIGEST_INVALID'
    | 'CLI_CHECKPOINT_LEASE_DURATION_INVALID'
    | 'CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID'
    | 'CLI_CHECKPOINT_CURSOR_INVALID'
    | 'CLI_CHECKPOINT_COUNTS_INVALID'
    | 'CLI_CHECKPOINT_PROGRESS_INVALID'
    | 'CLI_CHECKPOINT_PROGRESS_REGRESSION'
    | 'CLI_CHECKPOINT_COUNT_REGRESSION'
    | 'CLI_CHECKPOINT_IDENTITY_MISMATCH'
    | 'CLI_CHECKPOINT_STATE_DIGEST_MISMATCH'
    | 'CLI_CHECKPOINT_LEASE_ACTIVE'
    | 'CLI_CHECKPOINT_CLAIM_CONFLICT'
    | 'CLI_CHECKPOINT_ALREADY_FAILED'
    | 'CLI_CHECKPOINT_LEASE_LOST'
    | 'CLI_CHECKPOINT_SEQUENCE_INVALID'
    | 'CLI_CHECKPOINT_FAILURE_CODE_INVALID') {
    super(code);
    this.name = 'CliOperationCheckpointError';
  }
}

type ClaimInput = CliOperationIdentity & Readonly<{
  /** Reads a bounded, command-owned, secret/PII-free state manifest at this continuation boundary. */
  readonly readCurrentStateManifest: CliOperationStateManifestReader;
  readonly audit: CliOperationAuditContext;
  readonly leaseDurationMs?: number;
  readonly transactionTimeoutMs?: number;
}>;

type ClaimIdentity = CliOperationIdentity & Readonly<{ target: CliOperationIdentity['target'] }>;
type CheckpointTransaction = Prisma.TransactionClient;
type OperationRow = Awaited<ReturnType<CheckpointTransaction['cliOperationCheckpoint']['findUniqueOrThrow']>>;
type OperationMarker = Readonly<{ operationId: string }>;

function checkpointError(code: ConstructorParameters<typeof CliOperationCheckpointError>[0]): never {
  throw new CliOperationCheckpointError(code);
}

function normalizeIdentity(input: CliOperationIdentity): ClaimIdentity {
  if (typeof input.operationId !== 'string' || !operationIdPattern.test(input.operationId)) {
    checkpointError('CLI_CHECKPOINT_OPERATION_ID_INVALID');
  }
  let registeredVersion: number;
  try {
    registeredVersion = cliCommandVersionFor(input.command);
  } catch {
    checkpointError('CLI_CHECKPOINT_COMMAND_NOT_REGISTERED');
  }
  if (!Number.isSafeInteger(input.commandVersion) || input.commandVersion < 1) {
    checkpointError('CLI_CHECKPOINT_COMMAND_VERSION_MISMATCH');
  }
  if (input.commandVersion !== registeredVersion) checkpointError('CLI_CHECKPOINT_COMMAND_VERSION_MISMATCH');
  if (!(cliEnvironments as readonly string[]).includes(input.target.environment)
    || !targetFingerprintPattern.test(input.target.fingerprint)) {
    checkpointError('CLI_CHECKPOINT_TARGET_INVALID');
  }
  try {
    assertCliManifestDigest(input.inputManifestDigest);
  } catch {
    checkpointError('CLI_CHECKPOINT_INPUT_DIGEST_INVALID');
  }
  return {
    operationId: input.operationId.toLowerCase(),
    command: input.command,
    commandVersion: input.commandVersion,
    target: { environment: input.target.environment, fingerprint: input.target.fingerprint },
    inputManifestDigest: input.inputManifestDigest,
  };
}

function assertStateDigest(value: unknown): asserts value is string {
  try {
    assertCliManifestDigest(value);
  } catch {
    checkpointError('CLI_CHECKPOINT_STATE_DIGEST_INVALID');
  }
}

async function readStateManifestDigest(
  reader: CliOperationStateManifestReader,
  transaction: CheckpointTransaction,
  boundary: CliOperationStateBoundary,
): Promise<string> {
  const manifest = await reader(transaction, boundary);
  try {
    return computeCliManifestDigest(manifest);
  } catch {
    checkpointError('CLI_CHECKPOINT_STATE_DIGEST_INVALID');
  }
}

function normalizeAuditContext(
  input: CliOperationAuditContext,
  identity: ClaimIdentity,
): CliOperationLease['audit'] {
  if (input === null || typeof input !== 'object' || typeof input.reason !== 'string' || input.reason.trim().length < 5) {
    checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  }
  const mode = input.mode ?? 'apply';
  if (mode !== 'apply' && mode !== 'test-only') checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  if (mode === 'apply' && (typeof input.operatorUserId !== 'string' || input.operatorUserId.length === 0)) {
    checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  }
  if (mode === 'test-only' && input.operatorUserId !== null) checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  const expectedConfirmation = `${identity.command}@${identity.target.environment}:${identity.target.fingerprint}`;
  if (input.confirmation != null && typeof input.confirmation !== 'string') {
    checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  }
  if (mode === 'apply' && input.confirmation !== expectedConfirmation) {
    checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  }
  if (input.confirmation != null && input.confirmation !== expectedConfirmation) {
    checkpointError('CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID');
  }
  return {
    mode,
    operatorUserId: input.operatorUserId,
    reason: input.reason,
    ...(input.confirmation == null ? {} : { confirmation: input.confirmation }),
  };
}

function validateLeaseLimits(input: {
  readonly leaseDurationMs: number;
  readonly transactionTimeoutMs: number;
}): void {
  if (!Number.isSafeInteger(input.leaseDurationMs)
    || input.leaseDurationMs < cliOperationCheckpointLimits.minimumLeaseDurationMs
    || input.leaseDurationMs > cliOperationCheckpointLimits.maxLeaseDurationMs
    || !Number.isSafeInteger(input.transactionTimeoutMs)
    || input.transactionTimeoutMs < 1
    || input.transactionTimeoutMs >= input.leaseDurationMs) {
    checkpointError('CLI_CHECKPOINT_LEASE_DURATION_INVALID');
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateCursorTree(value: unknown, depth: number, state: { keys: number }): void {
  if (depth > cliOperationCheckpointLimits.maxJsonDepth) checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  if (typeof value === 'string') {
    if (value.length > cliOperationCheckpointLimits.maxCursorStringLength
      || emailValuePattern.test(value)
      || connectionUrlPattern.test(value)
      // eslint-disable-next-line no-control-regex -- Persisted cursors must be printable, bounded metadata.
      || /[\u0000-\u001f\u007f]/u.test(value)) {
      checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
    }
    return;
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) validateCursorTree(item, depth + 1, state);
    return;
  }
  if (!plainObject(value)) checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  for (const [key, item] of Object.entries(value)) {
    state.keys += 1;
    if (state.keys > cliOperationCheckpointLimits.maxJsonKeys
      || !cursorKeyPattern.test(key)
      || cursorSensitiveKeyPattern.test(key)) {
      checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
    }
    validateCursorTree(item, depth + 1, state);
  }
}

function normalizeCursor(value: unknown): Readonly<Record<string, CliManifestJsonValue>> {
  if (!plainObject(value)) checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  let serialized: string;
  try {
    serialized = canonicalizeCliManifest(value);
  } catch {
    checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  }
  if (Buffer.byteLength(serialized, 'utf8') > cliOperationCheckpointLimits.maxCursorAndCountsBytes) {
    checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  }
  validateCursorTree(parsed, 0, { keys: 0 });
  if (!plainObject(parsed)) checkpointError('CLI_CHECKPOINT_CURSOR_INVALID');
  return parsed as Readonly<Record<string, CliManifestJsonValue>>;
}

function normalizeCounts(
  value: unknown,
  previous: Readonly<Record<string, number>> = {},
): Readonly<Record<string, number>> {
  if (!plainObject(value)) checkpointError('CLI_CHECKPOINT_COUNTS_INVALID');
  const next: Record<string, number> = { ...previous };
  for (const [key, count] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)
      || !Number.isSafeInteger(count)
      || (count as number) < 0) {
      checkpointError('CLI_CHECKPOINT_COUNTS_INVALID');
    }
    if ((previous[key] ?? 0) > (count as number)) checkpointError('CLI_CHECKPOINT_COUNT_REGRESSION');
    next[key] = count as number;
  }
  const canonical = Object.fromEntries(Object.entries(next).sort(([left], [right]) => left.localeCompare(right)));
  if (Buffer.byteLength(JSON.stringify(canonical), 'utf8') > cliOperationCheckpointLimits.maxCursorAndCountsBytes) {
    checkpointError('CLI_CHECKPOINT_COUNTS_INVALID');
  }
  return canonical;
}

/** Exported for command-owned input normalization and focused safety tests. */
export function validateCliOperationCursor(value: unknown): Readonly<Record<string, CliManifestJsonValue>> {
  return normalizeCursor(value);
}

/** Exported for command-owned input normalization and focused safety tests. */
export function validateCliOperationCounts(
  value: unknown,
  previous: Readonly<Record<string, number>> = {},
): Readonly<Record<string, number>> {
  return normalizeCounts(value, previous);
}

function assertProgress(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maxPgInteger) {
    checkpointError('CLI_CHECKPOINT_PROGRESS_INVALID');
  }
}

function rowSnapshot(row: OperationRow): CliOperationCheckpointSnapshot {
  const cursor = normalizeCursor(row.cursor);
  const counts = normalizeCounts(row.counts);
  assertStateDigest(row.stateManifestDigest);
  assertProgress(row.progress);
  if (!Number.isSafeInteger(row.checkpointSequence) || row.checkpointSequence < 0 || row.checkpointSequence > maxPgInteger) {
    checkpointError('CLI_CHECKPOINT_SEQUENCE_INVALID');
  }
  return {
    operationId: row.operationId,
    command: row.command,
    commandVersion: row.commandVersion,
    environment: row.environment as CliEnvironment,
    targetFingerprint: row.targetFingerprint,
    inputManifestDigest: row.inputManifestDigest,
    stateManifestDigest: row.stateManifestDigest,
    status: row.status,
    checkpointSequence: row.checkpointSequence,
    cursor,
    progress: row.progress,
    counts,
    attempts: row.attempts,
    failureCode: row.failureCode,
  };
}

function assertRowIdentity(row: OperationRow, identity: ClaimIdentity): void {
  if (row.command !== identity.command
    || row.commandVersion !== identity.commandVersion
    || row.environment !== identity.target.environment
    || row.targetFingerprint !== identity.target.fingerprint
    || row.inputManifestDigest !== identity.inputManifestDigest) {
    checkpointError('CLI_CHECKPOINT_IDENTITY_MISMATCH');
  }
}

function auditInput(
  lease: Pick<CliOperationLease, 'identity' | 'audit'>,
  input: {
    readonly outcome: 'started' | 'checkpoint' | 'completed' | 'failed';
    readonly beforeManifestDigest: string;
    readonly afterManifestDigest?: string;
    readonly checkpointSequence?: number;
    readonly progress?: number;
    readonly counts?: Readonly<Record<string, number>>;
  },
) {
  return {
    command: lease.identity.command,
    commandVersion: lease.identity.commandVersion,
    target: lease.identity.target,
    outcome: input.outcome,
    reason: lease.audit.reason,
    operatorUserId: lease.audit.operatorUserId,
    mode: lease.audit.mode,
    confirmation: lease.audit.confirmation,
    operationId: lease.identity.operationId,
    inputManifestDigest: lease.identity.inputManifestDigest,
    beforeManifestDigest: input.beforeManifestDigest,
    ...(input.afterManifestDigest === undefined ? {} : { afterManifestDigest: input.afterManifestDigest }),
    ...(input.checkpointSequence === undefined ? {} : { checkpointSequence: input.checkpointSequence }),
    ...(input.progress === undefined ? {} : { checkpointCursor: input.progress }),
    ...(input.counts === undefined ? {} : { counts: input.counts }),
  } as const;
}

async function appendStartAudit(
  transaction: CheckpointTransaction,
  identity: ClaimIdentity,
  audit: CliOperationLease['audit'],
  stateManifestDigest: string,
): Promise<void> {
  await appendCliCommandAudit(transaction as never, auditInput({ identity, audit }, {
    outcome: 'started',
    beforeManifestDigest: stateManifestDigest,
  }));
}

function buildLease(
  row: OperationRow,
  identity: ClaimIdentity,
  audit: CliOperationLease['audit'],
  leaseDurationMs: number,
  transactionTimeoutMs: number,
  readCurrentStateManifest: ClaimInput['readCurrentStateManifest'],
): CliOperationLease {
  const snapshot = rowSnapshot(row);
  if (snapshot.status !== 'RUNNING' || row.leaseToken === null) checkpointError('CLI_CHECKPOINT_CLAIM_CONFLICT');
  return {
    identity,
    snapshot,
    leaseToken: row.leaseToken,
    leaseDurationMs,
    transactionTimeoutMs,
    readCurrentStateManifest,
    audit,
  };
}

/**
 * Create or acquire an operation in a database transaction, and append the
 * attempt's `started` audit row in that same transaction. Resume is accepted only
 * when the versioned command, declared target, input digest and command-owned
 * continuation-boundary state digest match the stored head. An active lease cannot be stolen; expired leases
 * are fenced by PostgreSQL `NOW()` and a fresh UUID token.
 */
export async function claimCliOperation(
  client: PrismaClient,
  input: ClaimInput,
): Promise<CliOperationClaimResult> {
  const identity = normalizeIdentity(input);
  if (typeof input.readCurrentStateManifest !== 'function') checkpointError('CLI_CHECKPOINT_STATE_DIGEST_INVALID');
  const audit = normalizeAuditContext(input.audit, identity);
  const leaseDurationMs = input.leaseDurationMs ?? cliOperationCheckpointLimits.defaultLeaseDurationMs;
  const transactionTimeoutMs = input.transactionTimeoutMs ?? cliOperationCheckpointLimits.defaultTransactionTimeoutMs;
  validateLeaseLimits({ leaseDurationMs, transactionTimeoutMs });
  const leaseToken = randomUUID();

  return client.$transaction(async (transaction) => {
    let existing = await transaction.cliOperationCheckpoint.findUnique({ where: { operationId: identity.operationId } });
    if (existing === null) {
      const initialBoundary: CliOperationStateBoundary = {
        checkpointSequence: 0,
        cursor: {},
        progress: 0,
        counts: {},
      };
      const initialStateManifestDigest = await readStateManifestDigest(
        input.readCurrentStateManifest,
        transaction,
        initialBoundary,
      );
      const inserted = await transaction.$queryRaw<OperationMarker[]>`
        INSERT INTO "CliOperationCheckpoint" (
          "operationId", "command", "commandVersion", "environment", "targetFingerprint",
          "inputManifestDigest", "stateManifestDigest", "status", "checkpointSequence",
          "cursor", "progress", "counts", "attempts", "leaseToken", "leaseExpiresAt", "updatedAt"
        ) VALUES (
          ${identity.operationId}::uuid, ${identity.command}, ${identity.commandVersion},
          ${identity.target.environment}, ${identity.target.fingerprint}, ${identity.inputManifestDigest},
          ${initialStateManifestDigest}, 'RUNNING'::"CliOperationStatus", 0,
          '{}'::jsonb, 0, '{}'::jsonb, 1, ${leaseToken}::uuid,
          NOW() + (${leaseDurationMs} * INTERVAL '1 millisecond'), NOW()
        )
        ON CONFLICT ("operationId") DO NOTHING
        RETURNING "operationId"
      `;
      if (inserted.length === 1) {
        const row = await transaction.cliOperationCheckpoint.findUniqueOrThrow({ where: { operationId: identity.operationId } });
        const snapshot = rowSnapshot(row);
        await appendStartAudit(transaction, identity, audit, snapshot.stateManifestDigest);
        return {
          kind: 'claimed',
          lease: buildLease(row, identity, audit, leaseDurationMs, transactionTimeoutMs, input.readCurrentStateManifest),
        };
      }
      existing = await transaction.cliOperationCheckpoint.findUnique({ where: { operationId: identity.operationId } });
    }

    if (existing === null) checkpointError('CLI_CHECKPOINT_CLAIM_CONFLICT');
    assertRowIdentity(existing, identity);
    const current = rowSnapshot(existing);
    if (current.status === 'COMPLETED') return { kind: 'completed', snapshot: current };
    if (current.status === 'FAILED') checkpointError('CLI_CHECKPOINT_ALREADY_FAILED');
    const currentStateManifestDigest = await readStateManifestDigest(
      input.readCurrentStateManifest,
      transaction,
      current,
    );
    if (current.stateManifestDigest !== currentStateManifestDigest) {
      checkpointError('CLI_CHECKPOINT_STATE_DIGEST_MISMATCH');
    }

    const claimed = await transaction.$queryRaw<OperationMarker[]>`
      UPDATE "CliOperationCheckpoint"
      SET "status" = 'RUNNING', "leaseToken" = ${leaseToken}::uuid,
          "leaseExpiresAt" = NOW() + (${leaseDurationMs} * INTERVAL '1 millisecond'),
          "attempts" = "attempts" + 1, "updatedAt" = NOW()
      WHERE "operationId" = ${identity.operationId}::uuid
        AND "command" = ${identity.command}
        AND "commandVersion" = ${identity.commandVersion}
        AND "environment" = ${identity.target.environment}
        AND "targetFingerprint" = ${identity.target.fingerprint}
        AND "inputManifestDigest" = ${identity.inputManifestDigest}
        AND "stateManifestDigest" = ${currentStateManifestDigest}
        AND "checkpointSequence" = ${current.checkpointSequence}
        AND (
          "status" = 'CHECKPOINTED'
          OR ("status" = 'RUNNING' AND "leaseExpiresAt" <= NOW())
        )
      RETURNING "operationId"
    `;
    if (claimed.length !== 1) checkpointError('CLI_CHECKPOINT_LEASE_ACTIVE');
    const row = await transaction.cliOperationCheckpoint.findUniqueOrThrow({ where: { operationId: identity.operationId } });
    const snapshot = rowSnapshot(row);
    await appendStartAudit(transaction, identity, audit, snapshot.stateManifestDigest);
    return {
      kind: 'claimed',
      lease: buildLease(row, identity, audit, leaseDurationMs, transactionTimeoutMs, input.readCurrentStateManifest),
    };
  }, {
    maxWait: 5_000,
    timeout: Math.min(transactionTimeoutMs, 15_000),
  });
}

async function fenceAndRenew(transaction: CheckpointTransaction, lease: CliOperationLease): Promise<void> {
  const { identity } = lease;
  const fenced = await transaction.$queryRaw<OperationMarker[]>`
    UPDATE "CliOperationCheckpoint"
    SET "leaseExpiresAt" = NOW() + (${lease.leaseDurationMs} * INTERVAL '1 millisecond'), "updatedAt" = NOW()
    WHERE "operationId" = ${identity.operationId}::uuid
      AND "command" = ${identity.command}
      AND "commandVersion" = ${identity.commandVersion}
      AND "environment" = ${identity.target.environment}
      AND "targetFingerprint" = ${identity.target.fingerprint}
      AND "inputManifestDigest" = ${identity.inputManifestDigest}
      AND "stateManifestDigest" = ${lease.snapshot.stateManifestDigest}
      AND "checkpointSequence" = ${lease.snapshot.checkpointSequence}
      AND "status" = 'RUNNING'
      AND "leaseToken" = ${lease.leaseToken}::uuid
      AND "leaseExpiresAt" > NOW()
    RETURNING "operationId"
  `;
  if (fenced.length !== 1) checkpointError('CLI_CHECKPOINT_LEASE_LOST');
}

function normalizeChunkUpdate<Result>(
  previous: CliOperationCheckpointSnapshot,
  update: CliOperationChunkUpdate<Result>,
): Readonly<{
  cursor: Readonly<Record<string, CliManifestJsonValue>>;
  cursorJson: string;
  progress: number;
  counts: Readonly<Record<string, number>>;
  countsJson: string;
}> {
  const cursor = normalizeCursor(update.cursor);
  const cursorJson = canonicalizeCliManifest(cursor);
  assertProgress(update.progress);
  if (update.progress < previous.progress) checkpointError('CLI_CHECKPOINT_PROGRESS_REGRESSION');
  const counts = normalizeCounts(update.counts ?? {}, previous.counts);
  const countsJson = JSON.stringify(counts);
  return { cursor, cursorJson, progress: update.progress, counts, countsJson };
}

/**
 * Run one domain chunk, checkpoint-head CAS, append-only checkpoint event and
 * `checkpoint` audit row in one PostgreSQL transaction. The caller must do all
 * business writes through the supplied transaction and must not perform external
 * side effects in `applyChunk`. The command-owned state reader is evaluated before
 * and after the callback in this transaction; command-specific locking/CAS remains
 * responsible for competing domain writers. A thrown error rolls back the chunk and
 * evidence.
 */
export async function commitCliOperationCheckpoint<Result>(
  client: PrismaClient,
  lease: CliOperationLease,
  applyChunk: (
    transaction: CheckpointTransaction,
    current: CliOperationCheckpointSnapshot,
  ) => Promise<CliOperationChunkUpdate<Result>>,
): Promise<Readonly<{ snapshot: CliOperationCheckpointSnapshot; result: Result }>> {
  if (!Number.isSafeInteger(lease.snapshot.checkpointSequence + 1)
    || lease.snapshot.checkpointSequence + 1 > maxPgInteger) {
    checkpointError('CLI_CHECKPOINT_SEQUENCE_INVALID');
  }
  return client.$transaction(async (transaction) => {
    await fenceAndRenew(transaction, lease);
    const beforeManifestDigest = await readStateManifestDigest(
      lease.readCurrentStateManifest,
      transaction,
      lease.snapshot,
    );
    if (beforeManifestDigest !== lease.snapshot.stateManifestDigest) {
      checkpointError('CLI_CHECKPOINT_STATE_DIGEST_MISMATCH');
    }
    const update = await applyChunk(transaction, lease.snapshot);
    const normalized = normalizeChunkUpdate(lease.snapshot, update);
    const nextSequence = lease.snapshot.checkpointSequence + 1;
    const afterManifestDigest = await readStateManifestDigest(
      lease.readCurrentStateManifest,
      transaction,
      {
        checkpointSequence: nextSequence,
        cursor: normalized.cursor,
        progress: normalized.progress,
        counts: normalized.counts,
      },
    );
    const committed = await transaction.$queryRaw<OperationMarker[]>`
      UPDATE "CliOperationCheckpoint"
      SET "checkpointSequence" = ${nextSequence},
          "cursor" = ${normalized.cursorJson}::jsonb,
          "progress" = ${normalized.progress},
          "counts" = ${normalized.countsJson}::jsonb,
          "stateManifestDigest" = ${afterManifestDigest},
          "status" = 'CHECKPOINTED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
          "updatedAt" = NOW()
      WHERE "operationId" = ${lease.identity.operationId}::uuid
        AND "command" = ${lease.identity.command}
        AND "commandVersion" = ${lease.identity.commandVersion}
        AND "environment" = ${lease.identity.target.environment}
        AND "targetFingerprint" = ${lease.identity.target.fingerprint}
        AND "inputManifestDigest" = ${lease.identity.inputManifestDigest}
        AND "stateManifestDigest" = ${lease.snapshot.stateManifestDigest}
        AND "checkpointSequence" = ${lease.snapshot.checkpointSequence}
        AND "status" = 'RUNNING'
        AND "leaseToken" = ${lease.leaseToken}::uuid
        AND "leaseExpiresAt" > NOW()
      RETURNING "operationId"
    `;
    if (committed.length !== 1) checkpointError('CLI_CHECKPOINT_LEASE_LOST');

    await transaction.cliOperationCheckpointEvent.create({
      data: {
        operationId: lease.identity.operationId,
        sequence: nextSequence,
        cursor: normalized.cursor as Prisma.InputJsonValue,
        progress: normalized.progress,
        counts: normalized.counts as Prisma.InputJsonValue,
        beforeManifestDigest: lease.snapshot.stateManifestDigest,
        afterManifestDigest,
      },
    });
    await appendCliCommandAudit(transaction as never, auditInput(lease, {
      outcome: 'checkpoint',
      beforeManifestDigest: lease.snapshot.stateManifestDigest,
      afterManifestDigest,
      checkpointSequence: nextSequence,
      progress: normalized.progress,
      counts: normalized.counts,
    }));

    return {
      snapshot: {
        ...lease.snapshot,
        status: 'CHECKPOINTED',
        checkpointSequence: nextSequence,
        cursor: normalized.cursor,
        progress: normalized.progress,
        counts: normalized.counts,
        stateManifestDigest: afterManifestDigest,
      },
      result: update.result,
    };
  }, { maxWait: 5_000, timeout: lease.transactionTimeoutMs });
}

/**
 * Atomically finalize the domain operation, mark its durable head complete and
 * append the terminal audit row. The state reader validates the stored head before
 * finalization and computes the terminal digest afterward in the same transaction.
 */
export async function completeCliOperation<Result>(
  client: PrismaClient,
  lease: CliOperationLease,
  finalize: (
    transaction: CheckpointTransaction,
    current: CliOperationCheckpointSnapshot,
  ) => Promise<CliOperationCompletion<Result>>,
): Promise<Readonly<{ snapshot: CliOperationCheckpointSnapshot; result: Result }>> {
  return client.$transaction(async (transaction) => {
    await fenceAndRenew(transaction, lease);
    const beforeManifestDigest = await readStateManifestDigest(
      lease.readCurrentStateManifest,
      transaction,
      lease.snapshot,
    );
    if (beforeManifestDigest !== lease.snapshot.stateManifestDigest) {
      checkpointError('CLI_CHECKPOINT_STATE_DIGEST_MISMATCH');
    }
    const completion = await finalize(transaction, lease.snapshot);
    const counts = normalizeCounts(completion.counts ?? {}, lease.snapshot.counts);
    const afterManifestDigest = await readStateManifestDigest(
      lease.readCurrentStateManifest,
      transaction,
      {
        checkpointSequence: lease.snapshot.checkpointSequence,
        cursor: lease.snapshot.cursor,
        progress: lease.snapshot.progress,
        counts,
      },
    );
    const countsJson = JSON.stringify(counts);
    const completed = await transaction.$queryRaw<OperationMarker[]>`
      UPDATE "CliOperationCheckpoint"
      SET "stateManifestDigest" = ${afterManifestDigest},
          "counts" = ${countsJson}::jsonb,
          "status" = 'COMPLETED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
          "finishedAt" = NOW(), "updatedAt" = NOW()
      WHERE "operationId" = ${lease.identity.operationId}::uuid
        AND "command" = ${lease.identity.command}
        AND "commandVersion" = ${lease.identity.commandVersion}
        AND "environment" = ${lease.identity.target.environment}
        AND "targetFingerprint" = ${lease.identity.target.fingerprint}
        AND "inputManifestDigest" = ${lease.identity.inputManifestDigest}
        AND "stateManifestDigest" = ${lease.snapshot.stateManifestDigest}
        AND "checkpointSequence" = ${lease.snapshot.checkpointSequence}
        AND "status" = 'RUNNING'
        AND "leaseToken" = ${lease.leaseToken}::uuid
        AND "leaseExpiresAt" > NOW()
      RETURNING "operationId"
    `;
    if (completed.length !== 1) checkpointError('CLI_CHECKPOINT_LEASE_LOST');
    await appendCliCommandAudit(transaction as never, auditInput(lease, {
      outcome: 'completed',
      beforeManifestDigest,
      afterManifestDigest,
      counts,
    }));
    return {
      snapshot: {
        ...lease.snapshot,
        status: 'COMPLETED',
        stateManifestDigest: afterManifestDigest,
        counts,
      },
      result: completion.result,
    };
  }, { maxWait: 5_000, timeout: lease.transactionTimeoutMs });
}

/** Mark an unrecoverable operation failed; retryable chunk failures should be allowed to expire and resume instead. */
export async function failCliOperation(
  client: PrismaClient,
  lease: CliOperationLease,
  failureCode: string,
): Promise<CliOperationCheckpointSnapshot> {
  if (!/^[A-Z][A-Z0-9_:-]{0,63}$/u.test(failureCode)) checkpointError('CLI_CHECKPOINT_FAILURE_CODE_INVALID');
  const counts = normalizeCounts({ failed: (lease.snapshot.counts.failed ?? 0) + 1 }, lease.snapshot.counts);
  const countsJson = JSON.stringify(counts);
  return client.$transaction(async (transaction) => {
    await fenceAndRenew(transaction, lease);
    const beforeManifestDigest = await readStateManifestDigest(
      lease.readCurrentStateManifest,
      transaction,
      lease.snapshot,
    );
    if (beforeManifestDigest !== lease.snapshot.stateManifestDigest) {
      checkpointError('CLI_CHECKPOINT_STATE_DIGEST_MISMATCH');
    }
    const failed = await transaction.$queryRaw<OperationMarker[]>`
      UPDATE "CliOperationCheckpoint"
      SET "status" = 'FAILED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
          "failureCode" = ${failureCode}, "finishedAt" = NOW(), "counts" = ${countsJson}::jsonb,
          "updatedAt" = NOW()
      WHERE "operationId" = ${lease.identity.operationId}::uuid
        AND "command" = ${lease.identity.command}
        AND "commandVersion" = ${lease.identity.commandVersion}
        AND "environment" = ${lease.identity.target.environment}
        AND "targetFingerprint" = ${lease.identity.target.fingerprint}
        AND "inputManifestDigest" = ${lease.identity.inputManifestDigest}
        AND "stateManifestDigest" = ${lease.snapshot.stateManifestDigest}
        AND "checkpointSequence" = ${lease.snapshot.checkpointSequence}
        AND "status" = 'RUNNING'
        AND "leaseToken" = ${lease.leaseToken}::uuid
        AND "leaseExpiresAt" > NOW()
      RETURNING "operationId"
    `;
    if (failed.length !== 1) checkpointError('CLI_CHECKPOINT_LEASE_LOST');
    await appendCliCommandAudit(transaction as never, auditInput(lease, {
      outcome: 'failed',
      beforeManifestDigest,
      afterManifestDigest: beforeManifestDigest,
      counts,
    }));
    return { ...lease.snapshot, status: 'FAILED', counts, failureCode };
  }, { maxWait: 5_000, timeout: lease.transactionTimeoutMs });
}
