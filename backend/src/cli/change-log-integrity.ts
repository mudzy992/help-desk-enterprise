import "dotenv/config";
import { cliBudgetFor } from "./safety/cli-command-manifest";
import { assertCliPageSize, createCliPrismaClient } from "./safety/cli-database";
import { resolveCliInvocation } from "./safety/cli-invocation";
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from "./safety/cli-operator-audit";
import { formatCliTarget, hasCliFlag } from "./safety/cli-target";
import {
  buildChangeLogCheckpoint,
  checkpointStartHeads,
  isCoveredByCheckpoint,
  readChangeLogCheckpointHeads,
  type ChangeLogCheckpointHead,
} from "../modules/change-log/change-log-checkpoint";
import { compareCanonicalJsonStrings } from "../modules/change-log/canonical-json-order";
import {
  verifyChangeLogChain,
  type ChangeLogChainRecord,
  type ChangeLogChainVerification,
} from "../modules/change-log/verify-change-log-chain";
import {
  changeLogChainOrder,
  changeLogSequenceOrder,
  latestCheckpointOrder,
} from "../modules/change-log/change-log-order";

/*
  W3.72 (`BA-clog-08`): the verification job, as a command an operator can run and
  cron can watch.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-integrity verify [--partition=<p>] [--checkpoint=<id>|latest] [--json]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-integrity checkpoint [--note="..."]

  `verify` walks the log in chain order and reports the **first** row that no
  longer links or no longer hashes to its own content. It never "repairs"
  anything: a mismatch is the evidence that something moved, and rewriting the
  hash would destroy exactly that. `checkpoint` publishes the current head of each
  partition, which is what lets a later verification continue after retention has
  legitimately removed old rows.

  W3.78 (`BA-clog-14`): `trace` reads the log by the correlation the rows carry —
  everything one request did, or everything one cause produced — in sequence order.
  A correlation id with no rows is not an error: it says the log has nothing for it.

  Exit codes: 0 intact (or traced), 2 a break was found, 1 the command could not run.
*/

export type ChangeLogIntegrityRow = ChangeLogChainRecord & {
  readonly sealedAt?: Date | null;
};

export type ChangeLogVerifyOptions = {
  readonly partition?: string;
  readonly checkpointId?: string;
  readonly batchSize?: number;
};

export type ChangeLogVerifyReport = {
  readonly ok: boolean;
  readonly checked: number;
  readonly legacy: number;
  readonly sealed: number;
  readonly partitions: number;
  readonly checkpointId: string | null;
  readonly heads: Readonly<Record<string, string>>;
  readonly failure?: Extract<ChangeLogChainVerification, { ok: false }>;
};

export type ChangeLogTraceRow = {
  readonly id: string;
  readonly sequence: bigint | null;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly createdAt: Date;
  readonly requestId: string | null;
  readonly causationId: string | null;
};

type IntegrityClient = {
  readonly changeLog: {
    findMany: (
      args: Record<string, unknown>,
    ) => Promise<readonly ChangeLogIntegrityRow[]>;
  };
  readonly changeLogCheckpoint: {
    findFirst: (args: Record<string, unknown>) => Promise<{
      readonly id: string;
      readonly createdAt: Date;
      readonly rowCount: number;
      readonly partitionHeads: unknown;
      readonly headsDigest: string;
      readonly note: string | null;
    } | null>;
    create: (args: {
      readonly data: Record<string, unknown>;
    }) => Promise<unknown>;
  };
};

const defaultBatchSize = 1_000;

const rowSelect = {
  id: true,
  entityType: true,
  entityId: true,
  reason: true,
  actorUserId: true,
  // W3.73 (`BA-clog-09`): the v2 envelope commits to the actor snapshot.
  actorType: true,
  actorSubject: true,
  actorLabel: true,
  diff: true,
  createdAt: true,
  hashVersion: true,
  chainPartition: true,
  previousHash: true,
  hash: true,
  sealedAt: true,
} as const;

async function loadCheckpoint(
  client: IntegrityClient,
  requested: string | undefined,
): Promise<{
  readonly id: string;
  readonly heads: Record<string, ChangeLogCheckpointHead>;
} | null> {
  if (requested === undefined) return null;
  const record = await client.changeLogCheckpoint.findFirst(
    requested === "latest"
      ? {
          orderBy: latestCheckpointOrder(),
          select: { id: true, partitionHeads: true },
        }
      : {
          where: { id: requested },
          select: { id: true, partitionHeads: true },
        },
  );
  if (record === null) throw new Error(`checkpoint ${requested} ne postoji`);
  return {
    id: record.id,
    heads: readChangeLogCheckpointHeads(record.partitionHeads),
  };
}

/**
 * Walks the log page by page and verifies each page against the heads the previous
 * page produced. Verification is incremental because the table is not: loading
 * every row of a production change log into memory to answer "is it intact" would
 * be a second outage.
 */
export async function verifyChangeLog(
  client: IntegrityClient,
  options: ChangeLogVerifyOptions = {},
): Promise<ChangeLogVerifyReport> {
  const checkpoint = await loadCheckpoint(client, options.checkpointId);
  const batchSize = options.batchSize ?? defaultBatchSize;
  let heads: Record<string, string> =
    checkpoint === null ? {} : checkpointStartHeads(checkpoint.heads);
  const startedPartitions = new Set<string>();
  let checked = 0;
  let legacy = 0;
  let sealed = 0;
  let cursor: string | undefined;
  let lastRow: ChangeLogIntegrityRow | undefined;

  for (;;) {
    const rows = await client.changeLog.findMany({
      where: {
        ...(options.partition === undefined
          ? {}
          : { chainPartition: options.partition }),
      },
      orderBy: changeLogChainOrder(),
      select: rowSelect,
      take: batchSize,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    if (rows.length === 0) break;

    const fresh =
      checkpoint === null
        ? rows
        : rows.filter((row) => !isCoveredByCheckpoint(row, checkpoint.heads));
    if (fresh.length > 0) {
      for (const row of fresh) {
        const hashed =
          row.hashVersion > 0 && row.hash !== null && row.previousHash !== null;
        if (!hashed && startedPartitions.has(row.chainPartition)) {
          return {
            ok: false,
            checked,
            legacy,
            sealed,
            partitions: Object.keys(heads).length,
            checkpointId: checkpoint?.id ?? null,
            heads,
            failure: {
              ok: false,
              checked,
              legacy,
              sealed,
              partitions: Object.keys(heads).length,
              heads,
              reason: "LEGACY_AFTER_CHAIN",
              recordId: row.id,
              partition: row.chainPartition,
              position: checked,
            },
          };
        }
        if (hashed) startedPartitions.add(row.chainPartition);
      }
      const result = verifyChangeLogChain({
        records: fresh,
        start: {
          partitionHeads: heads,
          ...(checkpoint === null ? {} : { checkpointId: checkpoint.id }),
        },
      });
      if (!result.ok) {
        return {
          ok: false,
          checked,
          legacy,
          sealed,
          partitions: Object.keys(heads).length,
          checkpointId: checkpoint?.id ?? null,
          heads,
          failure: result,
        };
      }
      heads = { ...result.heads };
      checked += result.checked;
      legacy += result.legacy;
      sealed += result.sealed;
    }

    lastRow = rows[rows.length - 1];
    cursor = lastRow.id;
    if (rows.length < batchSize) break;
  }

  return {
    ok: true,
    checked,
    legacy,
    sealed,
    partitions: Object.keys(heads).length,
    checkpointId: checkpoint?.id ?? null,
    heads,
  };
}

/** Publishes the current head of every partition as a checkpoint. */
export async function writeChangeLogCheckpoint(
  client: IntegrityClient,
  options: {
    readonly note?: string;
    readonly partition?: string;
    readonly batchSize?: number;
  } = {},
): Promise<{
  readonly id: string;
  readonly rowCount: number;
  readonly heads: Record<string, ChangeLogCheckpointHead>;
  readonly headsDigest: string;
}> {
  const batchSize = options.batchSize ?? defaultBatchSize;
  const heads: Record<string, ChangeLogCheckpointHead> = {};
  let rowCount = 0;
  let cursor: string | undefined;

  for (;;) {
    const rows = await client.changeLog.findMany({
      where: {
        hash: { not: null },
        ...(options.partition === undefined
          ? {}
          : { chainPartition: options.partition }),
      },
      orderBy: changeLogChainOrder(),
      select: rowSelect,
      take: batchSize,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      heads[row.chainPartition] = {
        hash: row.hash as string,
        throughCreatedAt: row.createdAt.toISOString(),
        throughId: row.id,
      };
      rowCount += 1;
    }
    cursor = rows[rows.length - 1].id;
    if (rows.length < batchSize) break;
  }

  const checkpoint = buildChangeLogCheckpoint({
    partitionHeads: heads,
    rowCount,
    ...(options.note === undefined ? {} : { note: options.note }),
  });
  const created = await client.changeLogCheckpoint.create({
    data: {
      createdAt: checkpoint.createdAt,
      rowCount: checkpoint.rowCount,
      partitionHeads: checkpoint.partitionHeads as unknown as Record<
        string,
        unknown
      >,
      headsDigest: checkpoint.headsDigest,
      note: checkpoint.note ?? null,
    },
  });
  const id = (created as { id?: string } | undefined)?.id ?? "unknown";
  return {
    id,
    rowCount,
    heads: checkpoint.partitionHeads as Record<string, ChangeLogCheckpointHead>,
    headsDigest: checkpoint.headsDigest,
  };
}

/**
 * W3.78 (`BA-clog-14`): "everything this request did", in the order it happened.
 *
 * The rows are read by the correlation column the writer filled in, so the answer
 * comes from the log rather than from a join with the access log — the access log
 * is rotated and redacted, the change log is the durable one.
 */
export async function traceChangeLog(
  client: IntegrityClient,
  input: {
    readonly requestId?: string;
    readonly causationId?: string;
    readonly limit?: number;
  },
): Promise<readonly ChangeLogTraceRow[]> {
  const filter =
    input.requestId !== undefined
      ? { requestId: input.requestId }
      : { causationId: input.causationId };
  const rows = await (
    client.changeLog as unknown as {
      findMany: (
        args: Record<string, unknown>,
      ) => Promise<readonly ChangeLogTraceRow[]>;
    }
  ).findMany({
    where: filter,
    orderBy: changeLogSequenceOrder(),
    take: Math.min(Math.max(input.limit ?? 200, 1), 1000),
    select: {
      id: true,
      sequence: true,
      entityType: true,
      entityId: true,
      reason: true,
      createdAt: true,
      requestId: true,
      causationId: true,
    },
  });
  return rows;
}

export function formatTraceReport(
  rows: readonly ChangeLogTraceRow[],
): readonly string[] {
  if (rows.length === 0) {
    return ["change log: nema redova za taj korelacijski id"];
  }
  return rows.map(
    (row) =>
      `${row.sequence === null ? "—" : row.sequence.toString()} ${row.createdAt.toISOString()} ` +
      `${row.entityType}/${row.entityId} ${row.reason}`,
  );
}

export function formatVerifyReport(
  report: ChangeLogVerifyReport,
): readonly string[] {
  if (!report.ok) {
    const failure = report.failure;
    return [
      `✗ change log chain: PREKINUTA (${failure?.reason ?? "UNKNOWN"})`,
      `  red: ${failure?.recordId ?? "?"} particija=${failure?.partition ?? "?"} pozicija=${failure?.position ?? "?"}`,
      failure?.expectedHash === undefined
        ? "  očekivano: —"
        : `  očekivano=${failure.expectedHash} nađeno=${failure.actualHash ?? "?"}`,
      `  provjereno prije prekida: ${report.checked}, legacy: ${report.legacy}, sealed: ${report.sealed}`,
    ];
  }
  return [
    `✓ change log chain: ${report.checked} redova provjereno, ${report.partitions} particija, ` +
      `${report.legacy} legacy, ${report.sealed} sealed` +
      (report.checkpointId === null
        ? ""
        : `, od checkpointa ${report.checkpointId}`),
    ...Object.keys(report.heads)
      .sort(compareCanonicalJsonStrings)
      .map((partition) => `  ${partition}: ${report.heads[partition]}`),
  ];
}

function parseOptions(argv: readonly string[]): {
  readonly command: string;
  readonly flags: ReadonlyMap<string, string | true>;
} {
  const [command = '', ...rest] = argv;
  const valueFlags = new Set(['partition', 'checkpoint', 'request', 'causation', 'limit', 'note']);
  const booleanFlags = new Set(['json', 'dry-run']);
  const commonValueFlags = new Set(['environment', 'reason', 'operator', 'confirm']);
  const commonBooleanFlags = new Set(['apply', 'remove', 'allow-production']);
  const flags = new Map<string, string | true>();
  const seen = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]!;
    if (!argument.startsWith('--')) throw new Error('CLI_UNEXPECTED_ARGUMENT');
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (seen.has(name)) throw new Error('CLI_DUPLICATE_FLAG');
    seen.add(name);
    if (commonBooleanFlags.has(name) || booleanFlags.has(name)) {
      if (separator >= 0) throw new Error('CLI_BOOLEAN_FLAG_HAS_VALUE');
      if (booleanFlags.has(name)) flags.set(name, true);
      continue;
    }
    if (!valueFlags.has(name) && !commonValueFlags.has(name)) {
      throw new Error(`CLI_UNKNOWN_FLAG:--${name.slice(0, 48)}`);
    }
    const value = separator < 0 ? rest[index + 1] : argument.slice(separator + 1);
    if (value === undefined || value.length === 0 || (separator < 0 && value.startsWith('--'))) {
      throw new Error(`CLI_FLAG_VALUE_REQUIRED:${name}`);
    }
    if (separator < 0) index += 1;
    if (valueFlags.has(name)) flags.set(name, value);
  }
  return { command, flags };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const { command, flags } = parseOptions(argv);
  if (!["verify", "checkpoint", "trace"].includes(command)) {
    console.error(
      "upotreba: change-log-integrity.js verify [--environment=<env>] [--partition=<p>] [--checkpoint=<id>|latest] [--json]\n" +
        '         change-log-integrity.js trace [--environment=<env>] --request=<id>|--causation=<id> [--json]\n' +
        '         change-log-integrity.js checkpoint [--environment=<env>] --apply --reason "..." --operator <admin> --confirm "<phrase>"',
    );
    return 2;
  }
  const invocation = resolveCliInvocation({
    command: 'change-log-integrity',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['partition', 'checkpoint', 'json', 'request', 'causation', 'limit', 'note', 'dry-run'],
    supportsApply: command === 'checkpoint',
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (command === 'checkpoint' && invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const budget = cliBudgetFor('change-log-integrity');
  const pageSize = assertCliPageSize('change-log-integrity', 1_000, budget);
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  if (command === 'checkpoint' && !invocation.apply) {
    console.log('Dry run: no checkpoint published.');
    console.log(`To write: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
    return 0;
  }
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const { prisma, stats } = createCliPrismaClient({ connectionString, command: 'change-log-integrity', budget, env });
  const client = prisma as unknown as IntegrityClient;

  try {
    if (command === "trace") {
      const requestId = typeof flags.get("request") === "string" ? (flags.get("request") as string) : undefined;
      const causationId = typeof flags.get("causation") === "string" ? (flags.get("causation") as string) : undefined;
      if ((requestId === undefined) === (causationId === undefined)) {
        console.error("--request=<id> ili --causation=<id> je obavezan.");
        return 2;
      }
      const limit = typeof flags.get("limit") === "string" ? Number(flags.get("limit")) : 200;
      const boundedLimit = assertCliPageSize('change-log-integrity', limit, budget);
      const rows = await traceChangeLog(client, {
        ...(requestId === undefined ? {} : { requestId }),
        ...(causationId === undefined ? {} : { causationId }),
        limit: boundedLimit,
      });
      if (flags.get("json") === true) console.log(JSON.stringify(rows, null, 2));
      else for (const line of formatTraceReport(rows)) console.log(line);
      return 0;
    }

    if (command === "verify") {
      const report = await verifyChangeLog(client, {
        batchSize: pageSize,
        ...(typeof flags.get("partition") === "string" ? { partition: flags.get("partition") as string } : {}),
        ...(typeof flags.get("checkpoint") === "string" ? { checkpointId: flags.get("checkpoint") as string } : {}),
      });
      if (flags.get("json") === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatVerifyReport(report)) console.log(line);
      return report.ok ? 0 : 2;
    }

    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const note = typeof flags.get("note") === "string" ? sanitizeCliReason(flags.get("note") as string) : undefined;
    const written = await runCliCommandWithAudit<Awaited<ReturnType<typeof writeChangeLogCheckpoint>>>(
      prisma as unknown as CliAuditClient,
      {
        command: 'change-log-integrity',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (result) => ({ outcome: 'completed', counts: { rows: result.rowCount, partitions: Object.keys(result.heads).length } }),
      },
      () => writeChangeLogCheckpoint(client, { batchSize: pageSize, ...(note === undefined ? {} : { note }) }),
    );
    if (flags.get("json") === true) console.log(JSON.stringify(written, null, 2));
    else {
      console.log(`✓ checkpoint ${written.id}: ${written.rowCount} redova, digest ${written.headsDigest}`);
      for (const partition of Object.keys(written.heads).sort(compareCanonicalJsonStrings)) {
        console.log(`  ${partition}: ${written.heads[partition].hash}`);
      }
    }
    if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(safeCliErrorMessage(error));
      process.exit(1);
    },
  );
}
