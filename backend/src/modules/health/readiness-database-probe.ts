export type ReadinessDatabaseTransaction = {
  $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown>;
  $queryRawUnsafe: <T = unknown>(sql: string, ...values: unknown[]) => Promise<T>;
};

export type ReadinessDatabaseClient = {
  $transaction<T>(
    work: (tx: ReadinessDatabaseTransaction) => Promise<T>,
    options?: { readonly timeout?: number; readonly maxWait?: number },
  ): Promise<T>;
};

export type ReadinessDatabaseProbePolicy = {
  /** Maximum time to wait for a pooled connection before failing the probe. */
  readonly maxWaitMs: number;
  /** PostgreSQL cancels the active statement before the outer readiness deadline. */
  readonly statementTimeoutMs: number;
  /** Bounds the complete interactive transaction, including its cleanup. */
  readonly transactionTimeoutMs: number;
};

export const readinessDatabaseProbePolicy: ReadinessDatabaseProbePolicy = {
  maxWaitMs: 500,
  statementTimeoutMs: 1_000,
  transactionTimeoutMs: 1_250,
};

/**
 * Runs one readiness query in a short transaction with a server-side deadline.
 *
 * Prisma's raw-query API does not accept an AbortSignal. PostgreSQL's transaction-
 * local `statement_timeout` therefore performs the actual query cancellation; the
 * bounded pool wait and interactive-transaction timeout cover connection acquisition
 * and cleanup. The timeout is local to this transaction and does not change the
 * shared application pool policy.
 */
export async function runReadinessDatabaseProbe<T>(
  prisma: ReadinessDatabaseClient,
  work: (tx: ReadinessDatabaseTransaction) => Promise<T>,
  options: {
    readonly signal?: AbortSignal;
    readonly policy?: Partial<ReadinessDatabaseProbePolicy>;
  } = {},
): Promise<T> {
  const policy = { ...readinessDatabaseProbePolicy, ...options.policy };
  assertPolicy(policy);
  options.signal?.throwIfAborted();

  return prisma.$transaction(
    async (tx) => {
      options.signal?.throwIfAborted();
      await tx.$queryRawUnsafe(
        'SELECT set_config($1, $2, true)',
        'statement_timeout',
        `${policy.statementTimeoutMs}ms`,
      );
      options.signal?.throwIfAborted();
      return work(tx);
    },
    { maxWait: policy.maxWaitMs, timeout: policy.transactionTimeoutMs },
  );
}

function assertPolicy(policy: ReadinessDatabaseProbePolicy): void {
  const positiveIntegers = [
    policy.maxWaitMs,
    policy.statementTimeoutMs,
    policy.transactionTimeoutMs,
  ];
  if (positiveIntegers.some((value) => !Number.isInteger(value) || value < 1)) {
    throw new RangeError('readiness database probe deadlines must be positive integers');
  }
  if (policy.statementTimeoutMs >= policy.transactionTimeoutMs) {
    throw new RangeError(
      'readiness database statement timeout must be shorter than its transaction timeout',
    );
  }
}
