/*
  W3.76 (`BA-clog-12`): what the log costs, in the units that grow.

  The audit found no row/byte budget and no metrics at all: the size of
  `ChangeLog` was discovered by the database, after the disk was full. Counting
  rows is not enough — one ticket update copies a whole description into `before`,
  `after` and each `changes` entry — so the report measures *bytes of the JSON*
  the database actually stores (`pg_column_size`, which is what fills the page),
  and the largest single diff, which is the row that will hurt first.

  The budget is supplied by the operator (rows and/or bytes), not invented here: a
  product default in code would be a number nobody chose, and it would be wrong for
  every installation that is not the one it was copied from. The report answers
  "are we inside the budget you set", and the command exits non-zero when not.
*/

export type ChangeLogStorageRow = {
  readonly entityType: string;
  readonly rows: number;
  readonly bytes: number;
  readonly sealedRows: number;
};

export type ChangeLogStorageReport = {
  readonly rows: number;
  readonly bytes: number;
  readonly sealedRows: number;
  readonly largestDiffBytes: number;
  readonly byEntityType: readonly ChangeLogStorageRow[];
};

export type ChangeLogStorageBudget = {
  readonly maximumRows?: number;
  readonly maximumBytes?: number;
};

export type ChangeLogStorageAssessment = {
  readonly withinBudget: boolean;
  /** One human sentence per exceeded limit; empty when inside the budget. */
  readonly exceeded: readonly string[];
};

export function assessChangeLogStorage(
  report: ChangeLogStorageReport,
  budget: ChangeLogStorageBudget,
): ChangeLogStorageAssessment {
  const exceeded: string[] = [];
  if (budget.maximumRows !== undefined && report.rows > budget.maximumRows) {
    exceeded.push(`rows ${report.rows} > ${budget.maximumRows}`);
  }
  if (budget.maximumBytes !== undefined && report.bytes > budget.maximumBytes) {
    exceeded.push(`bytes ${report.bytes} > ${budget.maximumBytes}`);
  }
  return { withinBudget: exceeded.length === 0, exceeded };
}

/**
 * Reads the budget from the environment. An empty or unparsable value is treated
 * as "not set" rather than as zero, because a typo must not turn every run red.
 */
export function readChangeLogStorageBudget(env: {
  readonly CHANGE_LOG_STORAGE_MAX_ROWS?: string;
  readonly CHANGE_LOG_STORAGE_MAX_BYTES?: string;
}): ChangeLogStorageBudget {
  return {
    ...readLimit(env.CHANGE_LOG_STORAGE_MAX_ROWS, 'maximumRows'),
    ...readLimit(env.CHANGE_LOG_STORAGE_MAX_BYTES, 'maximumBytes'),
  };
}

function readLimit(
  raw: string | undefined,
  key: 'maximumRows' | 'maximumBytes',
): Partial<ChangeLogStorageBudget> {
  if (raw === undefined || raw.trim() === '') {
    return {};
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return {};
  }
  return { [key]: Math.floor(value) };
}

type StorageClient = {
  readonly $queryRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<readonly unknown[]>;
};

/**
 * `groupBy` cannot sum the size of a `Json` column, so the sizes come from two SQL
 * statements. Both are read-only aggregates over an index-only scan of the table;
 * neither loads a diff into the application.
 */
export async function readChangeLogStorageReport(
  client: StorageClient,
): Promise<ChangeLogStorageReport> {
  const byEntityType = (await client.$queryRaw`
    SELECT "entityType" AS "entityType",
           COUNT(*)::int AS "rows",
           COALESCE(SUM(pg_column_size("diff")), 0)::bigint AS "bytes",
           COUNT(*) FILTER (WHERE "sealedAt" IS NOT NULL)::int AS "sealedRows"
    FROM "ChangeLog"
    GROUP BY "entityType"
    ORDER BY 3 DESC`) as readonly {
    readonly entityType: string;
    readonly rows: number;
    readonly bytes: bigint | number;
    readonly sealedRows: number;
  }[];
  const totals = (await client.$queryRaw`
    SELECT COALESCE(MAX(pg_column_size("diff")), 0)::int AS "largestDiffBytes",
           COALESCE(SUM(pg_column_size("diff")), 0)::bigint AS "bytes",
           COUNT(*)::int AS "rows",
           COUNT(*) FILTER (WHERE "sealedAt" IS NOT NULL)::int AS "sealedRows"
    FROM "ChangeLog"`) as readonly {
    readonly largestDiffBytes: number;
    readonly bytes: bigint | number;
    readonly rows: number;
    readonly sealedRows: number;
  }[];
  const total = totals[0];
  return {
    rows: Number(total?.rows ?? 0),
    bytes: Number(total?.bytes ?? 0),
    sealedRows: Number(total?.sealedRows ?? 0),
    largestDiffBytes: Number(total?.largestDiffBytes ?? 0),
    byEntityType: byEntityType.map((row) => ({
      entityType: row.entityType,
      rows: Number(row.rows),
      bytes: Number(row.bytes),
      sealedRows: Number(row.sealedRows),
    })),
  };
}
