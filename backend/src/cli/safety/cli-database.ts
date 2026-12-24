import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { PrismaClient } from '../../generated/prisma/client';
import { assertDatabaseTransport, databaseSessionOptions } from '../../common/database/database-runtime-contract';
import type { CliExecutionBudget } from './cli-command-manifest';

export type CliStatementBudget = Readonly<{
  readonly maxStatements: number;
  readonly maxRuntimeMs: number;
}>;

export type CliDatabaseStats = Readonly<{
  readonly statements: number;
  readonly elapsedMs: number;
  readonly transactionCount: number;
  readonly maxTransactionMs: number;
  readonly maxStatements: number;
  readonly maxRuntimeMs: number;
}>;

export class CliDatabaseBudgetError extends Error {
  constructor(readonly code: 'CLI_STATEMENT_BUDGET_EXCEEDED' | 'CLI_RUNTIME_BUDGET_EXCEEDED') {
    super(code);
    this.name = 'CliDatabaseBudgetError';
  }
}

/**
 * Tracks bounded work without retaining SQL text or bind values. Transaction
 * control statements are excluded so a refused chunk can always roll back.
 */
export function createCliStatementBudgetTracker(
  budget: CliStatementBudget,
  now: () => number = Date.now,
): {
  beforeQuery(sql: string): void;
  recordTransaction(elapsedMs: number): void;
  snapshot(): CliDatabaseStats;
} {
  if (!Number.isSafeInteger(budget.maxStatements) || budget.maxStatements < 1) {
    throw new Error('CLI_BUDGET_INVALID:maxStatements');
  }
  if (!Number.isSafeInteger(budget.maxRuntimeMs) || budget.maxRuntimeMs < 1) {
    throw new Error('CLI_BUDGET_INVALID:maxRuntimeMs');
  }
  const startedAt = now();
  let statements = 0;
  let transactionCount = 0;
  let maxTransactionMs = 0;
  return {
    beforeQuery(sql: string): void {
      if (/^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/iu.test(sql)) return;
      if (now() - startedAt > budget.maxRuntimeMs) {
        throw new CliDatabaseBudgetError('CLI_RUNTIME_BUDGET_EXCEEDED');
      }
      if (statements >= budget.maxStatements) {
        throw new CliDatabaseBudgetError('CLI_STATEMENT_BUDGET_EXCEEDED');
      }
      statements += 1;
    },
    recordTransaction(elapsedMs: number): void {
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error('CLI_TRANSACTION_MEASUREMENT_INVALID');
      transactionCount += 1;
      maxTransactionMs = Math.max(maxTransactionMs, elapsedMs);
    },
    snapshot(): CliDatabaseStats {
      return {
        statements,
        elapsedMs: Math.max(0, now() - startedAt),
        transactionCount,
        maxTransactionMs,
        maxStatements: budget.maxStatements,
        maxRuntimeMs: budget.maxRuntimeMs,
      };
    },
  };
}

function queryText(args: readonly unknown[]): string {
  const first = args[0];
  if (typeof first === 'string') return first;
  if (first !== null && typeof first === 'object' && 'text' in first && typeof first.text === 'string') {
    return first.text;
  }
  return '';
}

function instrumentClient(client: PoolClient, tracker: ReturnType<typeof createCliStatementBudgetTracker>): void {
  const original = client.query.bind(client);
  client.query = ((...args: Parameters<typeof original>) => {
    tracker.beforeQuery(queryText(args));
    return original(...args);
  }) as typeof client.query;
}

function validatedPoolConfig(input: {
  readonly connectionString: string;
  readonly command: string;
  readonly budget: CliExecutionBudget;
}): PoolConfig {
  for (const [key, value] of Object.entries(input.budget)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`CLI_BUDGET_INVALID:${key}`);
  }
  if (input.budget.transactionTimeoutMs > input.budget.maxRuntimeMs) {
    throw new Error('CLI_BUDGET_INVALID:transactionTimeoutMs');
  }
  const label = input.command.replace(/[^a-zA-Z0-9._-]/gu, '-').slice(0, 32);
  return {
    connectionString: input.connectionString,
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    application_name: `service-desk-cli:${label}`,
    options: databaseSessionOptions({
      statementTimeoutMs: input.budget.statementTimeoutMs,
      lockTimeoutMs: input.budget.lockTimeoutMs,
      idleInTransactionTimeoutMs: input.budget.idleInTransactionTimeoutMs,
    }),
  };
}

function safeInitReason(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    if ('code' in error && typeof error.code === 'string' && /^[A-Z0-9_.:-]{1,64}$/u.test(error.code)) return error.code;
    if ('message' in error && typeof error.message === 'string' && /^[A-Z][A-Z0-9_:./=@-]{2,128}$/u.test(error.message)) return error.message;
    if ('name' in error && typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,48}$/u.test(error.name)) {
      return error.name.toUpperCase();
    }
  }
  return 'UNKNOWN';
}

export type CliPrismaHandle = Readonly<{
  readonly prisma: PrismaClient;
  readonly stats: () => CliDatabaseStats;
}>;

/**
 * CLI-local PostgreSQL pool: bounded statement/lock/idle-transaction timeouts,
 * a four-connection ceiling, per-invocation statement/runtime budgets, and
 * capped Prisma transaction deadlines. This deliberately does not reuse the
 * API/worker common pool or its request metrics (W1.21 seed work stays separate).
 */
export function createCliPrismaClient(input: {
  readonly connectionString: string;
  readonly command: string;
  readonly budget: CliExecutionBudget;
  readonly env?: NodeJS.ProcessEnv;
}): CliPrismaHandle {
  try {
    assertDatabaseTransport(input.connectionString, input.env ?? process.env);
  } catch (error) {
    throw new Error(`CLI_DB_INIT_TRANSPORT:${safeInitReason(error)}`);
  }
  let tracker: ReturnType<typeof createCliStatementBudgetTracker>;
  try {
    tracker = createCliStatementBudgetTracker({
      maxStatements: input.budget.maxStatements,
      maxRuntimeMs: input.budget.maxRuntimeMs,
    });
  } catch (error) {
    throw new Error(`CLI_DB_INIT_BUDGET:${safeInitReason(error)}`);
  }
  let pool: Pool;
  try {
    pool = new Pool(validatedPoolConfig(input));
    pool.on('connect', (client) => instrumentClient(client, tracker));
  } catch (error) {
    throw new Error(`CLI_DB_INIT_POOL:${safeInitReason(error)}`);
  }
  let prisma: PrismaClient;
  try {
    prisma = new PrismaClient({
      adapter: new PrismaPg(pool, { disposeExternalPool: true }),
      transactionOptions: {
        maxWait: 5_000,
        timeout: input.budget.transactionTimeoutMs,
      },
    });
    capTransactionTimeout(prisma, input.budget.transactionTimeoutMs, tracker.recordTransaction);
  } catch (error) {
    void pool.end();
    throw new Error(`CLI_DB_INIT_PRISMA:${safeInitReason(error)}`);
  }
  return { prisma, stats: () => tracker.snapshot() };
}

/**
 * Prisma allows per-call transaction options to override constructor defaults.
 * A CLI's manifest budget is a hard ceiling, so clamp both interactive and array
 * transaction calls even if a domain method requests a longer duration.
 */
function capTransactionTimeout(
  prisma: PrismaClient,
  timeoutMs: number,
  recordTransaction: (elapsedMs: number) => void,
): void {
  const mutable = prisma as unknown as {
    $transaction: (arg: unknown, options?: { maxWait?: number; timeout?: number }) => Promise<unknown>;
  };
  const original = mutable.$transaction.bind(prisma);
  mutable.$transaction = async (arg, options = {}) => {
    const startedAt = Date.now();
    try {
      return await original(arg, {
        maxWait: Math.min(options.maxWait ?? 5_000, 5_000),
        timeout: Math.min(options.timeout ?? timeoutMs, timeoutMs),
      });
    } finally {
      recordTransaction(Math.max(0, Date.now() - startedAt));
    }
  };
}

/** Refuse a page larger than the command's reviewed maximum instead of silently truncating it. */
export function assertCliPageSize(command: string, requested: number, budget: CliExecutionBudget): number {
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > budget.maxRowsPerChunk) {
    throw new Error(`CLI_PAGE_SIZE_EXCEEDED:${command}:${budget.maxRowsPerChunk}`);
  }
  return requested;
}

/** Safe error code for audit/output: never include database values or query text. */
export function cliDatabaseErrorCode(error: unknown): string {
  if (error instanceof CliDatabaseBudgetError) return error.code;
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return `DATABASE_${error.code.slice(0, 32).replace(/[^A-Z0-9_-]/giu, '_')}`;
  }
  return 'CLI_OPERATION_FAILED';
}
