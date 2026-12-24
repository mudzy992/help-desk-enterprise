import { randomUUID } from 'node:crypto';
import { auditLogActions, auditLogEntityTypes } from '../../modules/audit-log/audit-log.constants';
import { appendAuditLog } from '../../modules/audit-log/append-audit-log';
import { recordAuditEntry } from '../../modules/audit-log/record-audit-entry';
import { authorizationRoleKeys } from '../../modules/authorization/authorization.constants';
import type { RecordAuditEntryInput } from '../../modules/audit-log/audit-log.types';
import { cliCommandVersionFor, type CliExecutionBudget } from './cli-command-manifest';
import { assertCliManifestDigest, computeCliManifestDigest } from './cli-manifest-digest';
import type { CliTarget } from './cli-target';

/** `apply` is an operator-authorized write; `test-only` is separately fenced and never impersonates an operator. */
export type CliCommandMode = 'apply' | 'test-only' | 'bootstrap';
export type CliCommandOutcome = 'started' | 'completed' | 'failed' | 'checkpoint';

export type CliCommandAuditInput = Readonly<{
  readonly command: string;
  readonly target: Pick<CliTarget, 'environment' | 'fingerprint'>;
  readonly outcome: CliCommandOutcome;
  readonly reason: string | null;
  readonly operatorUserId: string | null;
  readonly confirmation?: string | null;
  /** Optional stable correlation shared by the start and terminal rows. */
  readonly operationId?: string;
  /** Closed command contract version, sourced from the manifest for ordinary callers. */
  readonly commandVersion?: number;
  /** Digest of operation inputs; raw input values never enter audit metadata. */
  readonly inputManifestDigest?: string | null;
  /** The manifest commitment immediately before this event. */
  readonly beforeManifestDigest?: string | null;
  /** `null` while no terminal or checkpoint manifest has been produced. */
  readonly afterManifestDigest?: string | null;
  /** Opaque numeric progress, present only on checkpoint events. */
  readonly checkpointSequence?: number;
  readonly checkpointCursor?: number;
  readonly counts?: Readonly<Record<string, number>>;
  /** Defaults to `apply` for the existing W1.5 call sites. */
  readonly mode?: CliCommandMode;
}>;

type OperatorRow = Readonly<{
  id: string;
  userRoles: readonly Readonly<{ role: Readonly<{ key: string }> }>[];
}>;

export type CliOperatorClient = Readonly<{
  user: {
    findFirst(args: {
      where: {
        email: { equals: string; mode: 'insensitive' };
        isActive: true;
        anonymizedAt: null;
      };
      select: { id: true; userRoles: { select: { role: { select: { key: true } } } } };
    }): Promise<OperatorRow | null>;
  };
}>;

export type CliAuditClient = CliOperatorClient & Parameters<typeof recordAuditEntry>[0];

const privilegedRoles = new Set<string>([authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin]);

export class CliOperatorError extends Error {
  constructor(readonly reason: string, readonly exitCode = 2) {
    super(reason);
    this.name = 'CliOperatorError';
  }
}

export class CliAuditError extends Error {
  constructor(readonly code: 'CLI_AUDIT_START_FAILED' | 'CLI_AUDIT_TERMINAL_WRITE_FAILED' | 'CLI_AUDIT_OPERATOR_REQUIRED' | 'CLI_AUDIT_REASON_REQUIRED' | 'CLI_AUDIT_BUDGET_EXCEEDED' | 'CLI_AUDIT_INPUT_DIGEST_MISMATCH') {
    super(code);
    this.name = 'CliAuditError';
  }
}

/** A deactivated, anonymized or non-administrative account cannot authorize a CLI write. */
export async function resolveCliOperatorId(client: CliOperatorClient, email: string): Promise<string> {
  const operator = await client.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' }, isActive: true, anonymizedAt: null },
    select: { id: true, userRoles: { select: { role: { select: { key: true } } } } },
  });
  if (operator === null) throw new CliOperatorError('CLI_OPERATOR_NOT_FOUND');
  const keys = operator.userRoles.map((assignment) => assignment.role.key);
  if (!keys.some((key) => privilegedRoles.has(key))) throw new CliOperatorError('CLI_OPERATOR_NOT_PRIVILEGED');
  return operator.id;
}

/** Redacts credentials, connection URLs and direct account identifiers from operator prose. */
export function sanitizeCliReason(reason: string): string {
  return reason
    .trim()
    .replace(/(?:postgres(?:ql)?|redis|mysql):\/\/[^\s]+/giu, '[redacted-url]')
    .replace(/\b(password|secret|token|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/giu, '$1=[redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[email]')
    // eslint-disable-next-line no-control-regex -- Strip C0/DEL controls before operator-controlled text is logged.
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .slice(0, 256);
}

function safeCountRecord(counts: Readonly<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('CLI_AUDIT_COUNTS_INVALID');
    }
    result[key] = value;
  }
  return result;
}

function assertOperationId(value: string | undefined): void {
  if (value !== undefined && (!/^[A-Za-z0-9._:-]{1,128}$/u.test(value))) {
    throw new Error('CLI_AUDIT_OPERATION_ID_INVALID');
  }
}

function assertCheckpointMetadata(input: CliCommandAuditInput): void {
  if (input.outcome !== 'checkpoint') {
    if (input.checkpointSequence !== undefined || input.checkpointCursor !== undefined) {
      throw new Error('CLI_AUDIT_CHECKPOINT_FIELDS_UNEXPECTED');
    }
    return;
  }
  if (!Number.isSafeInteger(input.checkpointSequence) || (input.checkpointSequence ?? 0) < 1) {
    throw new Error('CLI_AUDIT_CHECKPOINT_SEQUENCE_INVALID');
  }
  if (!Number.isSafeInteger(input.checkpointCursor) || (input.checkpointCursor ?? -1) < 0) {
    throw new Error('CLI_AUDIT_CHECKPOINT_CURSOR_INVALID');
  }
  if (input.inputManifestDigest == null) throw new Error('CLI_AUDIT_CHECKPOINT_INPUT_DIGEST_REQUIRED');
  if (input.beforeManifestDigest == null || input.afterManifestDigest == null) {
    throw new Error('CLI_AUDIT_CHECKPOINT_STATE_DIGEST_REQUIRED');
  }
}

/** Exported so the real `prepareAuditEntry` schema validates the closed metadata contract. */
export function buildCliCommandAuditEntry(input: CliCommandAuditInput): RecordAuditEntryInput {
  const mode = input.mode ?? 'apply';
  if (!/^[a-z0-9][a-z0-9:-]{0,63}$/u.test(input.command)) throw new Error('CLI_AUDIT_COMMAND_INVALID');
  if (!/^[a-f0-9]{12}$/iu.test(input.target.fingerprint)) throw new Error('CLI_AUDIT_FINGERPRINT_INVALID');
  if (mode === 'apply' && input.operatorUserId === null) throw new Error('CLI_AUDIT_OPERATOR_REQUIRED');
  if (mode !== 'bootstrap' && (input.reason === null || sanitizeCliReason(input.reason).length < 5)) {
    throw new Error('CLI_AUDIT_REASON_INVALID');
  }
  assertOperationId(input.operationId);

  const registeredVersion = cliCommandVersionFor(input.command);
  const commandVersion = input.commandVersion ?? registeredVersion;
  if (!Number.isSafeInteger(commandVersion) || commandVersion < 1 || commandVersion !== registeredVersion) {
    throw new Error('CLI_AUDIT_COMMAND_VERSION_MISMATCH');
  }
  const counts = input.counts === undefined ? undefined : safeCountRecord(input.counts);
  const inputManifestDigest = input.inputManifestDigest ?? null;
  const beforeManifestDigest = input.beforeManifestDigest ?? null;
  const afterManifestDigest = input.afterManifestDigest ?? null;
  if (inputManifestDigest !== null) assertCliManifestDigest(inputManifestDigest);
  if (beforeManifestDigest !== null) assertCliManifestDigest(beforeManifestDigest);
  if (afterManifestDigest !== null) assertCliManifestDigest(afterManifestDigest);
  assertCheckpointMetadata(input);

  const metadata = {
    command: input.command,
    commandVersion,
    environment: input.target.environment,
    mode: mode === 'bootstrap' ? 'bootstrap' : mode,
    outcome: input.outcome,
    operationId: input.operationId ?? null,
    inputManifestDigest,
    beforeManifestDigest,
    afterManifestDigest,
    targetFingerprint: input.target.fingerprint,
    ...(input.reason === null ? {} : { reason: sanitizeCliReason(input.reason) }),
    ...(input.confirmation == null ? {} : { confirmation: input.confirmation }),
    ...(counts === undefined ? {} : { counts }),
    ...(input.checkpointSequence === undefined ? {} : { checkpointSequence: input.checkpointSequence }),
    ...(input.checkpointCursor === undefined ? {} : { checkpointCursor: input.checkpointCursor }),
  };
  return {
    action: auditLogActions.cliCommandExecuted,
    entityType: auditLogEntityTypes.cliCommand,
    entityId: `${input.command}@${input.target.environment}:${input.target.fingerprint}`,
    actorUserId: input.operatorUserId,
    ...(input.operationId === undefined ? {} : { requestId: input.operationId }),
    organizationalUnitId: null,
    metadata: metadata as never,
  };
}

/** Append the terminal CLI audit row to a transaction that already owns the command's writes. */
export async function appendCliCommandAudit(
  transaction: Parameters<typeof appendAuditLog>[0],
  input: CliCommandAuditInput,
): Promise<void> {
  await appendAuditLog(transaction, buildCliCommandAuditEntry(input));
}

/** A standalone row, used for the fail-closed start gate and terminal summary. */
export async function recordCliCommandAudit(
  prisma: Parameters<typeof recordAuditEntry>[0],
  input: CliCommandAuditInput,
): Promise<void> {
  await recordAuditEntry(prisma, buildCliCommandAuditEntry(input));
}

export type CliCommandAuditSummary = Readonly<{
  readonly outcome: 'completed' | 'failed';
  readonly counts?: Readonly<Record<string, number>>;
  readonly beforeManifestDigest?: string;
  readonly afterManifestDigest?: string;
}>;

export type CliCommandAuditContext = Readonly<{
  readonly operatorUserId: string | null;
  readonly operationId: string;
}>;

export type CliCommandAuditStats = Readonly<{
  readonly statements: number;
  readonly elapsedMs: number;
  readonly maxStatements: number;
  readonly maxRuntimeMs: number;
}>;

/**
 * Resolve the real actor, append `started` before calling user code, and append a
 * terminal row on success/failure. If the first audit insert fails, business
 * work is never entered. Only stable error codes and numeric counts are audited.
 */
export async function runCliCommandWithAudit<Result>(
  client: CliOperatorClient & Parameters<typeof recordAuditEntry>[0],
  input: {
    readonly command: string;
    readonly target: Pick<CliTarget, 'environment' | 'fingerprint'>;
    readonly mode?: Exclude<CliCommandMode, 'bootstrap'>;
    readonly reason: string | null;
    readonly operatorEmail?: string | null;
    readonly confirmation?: string | null;
    readonly operationId?: string;
    /** Optional normalized, secret/PII-free input; only its canonical digest is persisted. */
    readonly inputManifest?: unknown;
    readonly inputManifestDigest?: string;
    /** Resume starts can continue from the previous durable after-manifest. */
    readonly beforeManifestDigest?: string;
    readonly budget?: CliExecutionBudget;
    readonly databaseStats?: () => CliCommandAuditStats;
    readonly summarize?: (result: NoInfer<Result>) => CliCommandAuditSummary;
    readonly summarizeFailure?: (error: unknown) => CliCommandAuditSummary;
  },
  work: (context: CliCommandAuditContext) => Promise<Result>,
): Promise<Result> {
  const mode = input.mode ?? 'apply';
  const operationId = input.operationId ?? randomUUID();
  assertOperationId(operationId);
  const commandVersion = cliCommandVersionFor(input.command);
  const computedInputManifestDigest = input.inputManifest === undefined
    ? undefined
    : computeCliManifestDigest(input.inputManifest);
  if (
    input.inputManifestDigest !== undefined
    && computedInputManifestDigest !== undefined
    && input.inputManifestDigest !== computedInputManifestDigest
  ) {
    throw new CliAuditError('CLI_AUDIT_INPUT_DIGEST_MISMATCH');
  }
  const inputManifestDigest = input.inputManifestDigest ?? computedInputManifestDigest;
  if (inputManifestDigest !== undefined) assertCliManifestDigest(inputManifestDigest);
  if (input.beforeManifestDigest !== undefined) assertCliManifestDigest(input.beforeManifestDigest);
  const operatorUserId = mode === 'test-only'
    ? null
    : input.operatorEmail
      ? await resolveCliOperatorId(client, input.operatorEmail)
      : null;
  if (mode === 'apply' && operatorUserId === null) throw new CliAuditError('CLI_AUDIT_OPERATOR_REQUIRED');
  if (input.reason === null || sanitizeCliReason(input.reason).length < 5) {
    throw new CliAuditError('CLI_AUDIT_REASON_REQUIRED');
  }

  const base = {
    command: input.command,
    target: input.target,
    mode,
    reason: input.reason,
    operatorUserId,
    confirmation: input.confirmation,
    operationId,
    commandVersion,
    ...(inputManifestDigest === undefined ? {} : { inputManifestDigest }),
    ...(input.beforeManifestDigest === undefined ? {} : { beforeManifestDigest: input.beforeManifestDigest }),
  } as const;
  try {
    await recordCliCommandAudit(client, { ...base, outcome: 'started' });
  } catch {
    throw new CliAuditError('CLI_AUDIT_START_FAILED');
  }

  try {
    const result = await work({ operatorUserId, operationId });
    const summary = input.summarize?.(result) ?? defaultCliAuditSummary(result);
    const stats = readBudgetStats(input.databaseStats, input.budget);
    if (stats.exceeded) throw new CliAuditError('CLI_AUDIT_BUDGET_EXCEEDED');
    const counts = addStats(summary.counts, stats.value);
    await recordCliCommandAudit(client, {
      ...base,
      outcome: summary.outcome,
      ...(summary.beforeManifestDigest === undefined ? {} : { beforeManifestDigest: summary.beforeManifestDigest }),
      ...(summary.afterManifestDigest === undefined ? {} : { afterManifestDigest: summary.afterManifestDigest }),
      ...(counts === undefined ? {} : { counts }),
    });
    return result;
  } catch (error) {
    try {
      const stats = readBudgetStats(input.databaseStats, input.budget);
      const failureSummary = input.summarizeFailure?.(error);
      const counts = addStats(failureSummary?.counts ?? { failed: 1 }, stats.exceeded ? undefined : stats.value);
      await recordCliCommandAudit(client, {
        ...base,
        outcome: 'failed',
        ...(failureSummary?.beforeManifestDigest === undefined ? {} : { beforeManifestDigest: failureSummary.beforeManifestDigest }),
        ...(failureSummary?.afterManifestDigest === undefined ? {} : { afterManifestDigest: failureSummary.afterManifestDigest }),
        ...(counts === undefined ? {} : { counts }),
      });
    } catch {
      throw new CliAuditError('CLI_AUDIT_TERMINAL_WRITE_FAILED');
    }
    throw error;
  }
}

function readBudgetStats(
  getStats: (() => CliCommandAuditStats) | undefined,
  budget: CliExecutionBudget | undefined,
): { readonly value?: CliCommandAuditStats; readonly exceeded: boolean } {
  if (getStats === undefined) return { exceeded: false };
  const value = getStats();
  return {
    value,
    exceeded: budget !== undefined &&
      (value.elapsedMs > budget.maxRuntimeMs || value.statements > budget.maxStatements),
  };
}

function addStats(
  counts: Readonly<Record<string, number>> | undefined,
  stats: CliCommandAuditStats | undefined,
): Readonly<Record<string, number>> | undefined {
  if (stats === undefined) return counts;
  return { ...counts, statementCount: stats.statements, elapsedMs: stats.elapsedMs };
}

function defaultCliAuditSummary<Result>(result: Result): CliCommandAuditSummary {
  if (typeof result === 'number') {
    return { outcome: result === 0 ? 'completed' : 'failed', counts: { exitCode: result } };
  }
  return { outcome: 'completed' };
}

/** Stable stderr/audit-safe error text; never includes SQL, database URLs or arbitrary messages. */
export function safeCliErrorMessage(error: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object' && !seen.has(current); depth += 1) {
    seen.add(current);
    if (current instanceof CliOperatorError) return current.reason;
    if (current instanceof CliAuditError) return current.code;
    if ('reason' in current && typeof current.reason === 'string' && /^[A-Z][A-Z0-9_:./=@-]{0,128}$/u.test(current.reason)) {
      return current.reason;
    }
    if ('code' in current && typeof current.code === 'string' && /^[A-Z][A-Z0-9_.:-]{0,96}$/u.test(current.code)) {
      return current.code;
    }
    if ('message' in current && typeof current.message === 'string' && /^[A-Z][A-Z0-9_:./=@-]{2,128}$/u.test(current.message)) {
      return current.message;
    }
    if ('cause' in current) {
      current = current.cause;
      continue;
    }
    if ('name' in current && typeof current.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,48}$/u.test(current.name)) {
      const kind = current.name.replace(/Error$/u, '').toUpperCase();
      return kind === '' ? 'CLI_ERROR' : `CLI_${kind}`;
    }
    break;
  }
  return 'CLI_OPERATION_FAILED';
}
