import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import type { PrismaService } from '../common/prisma/prisma.service';
import {
  computeConfigSnapshotIntegrity,
  readConfigSnapshotIntegrityState,
  type ConfigSnapshotIntegrityState,
} from '../modules/config-versioning/config-snapshot-integrity';
import { ConfigVersioningRepository } from '../modules/config-versioning/config-versioning.repository';
import { cliBudgetFor, cliCommandVersionFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import {
  resolveCliOperatorId,
  safeCliErrorMessage,
  type CliCommandAuditStats,
  type CliOperatorClient,
} from './safety/cli-operator-audit';
import {
  claimCliOperation,
  commitCliOperationCheckpoint,
  completeCliOperation,
  failCliOperation,
  type CliOperationAuditContext,
  type CliOperationCheckpointSnapshot,
  type CliOperationStateBoundary,
} from './safety/cli-operation-checkpoints';
import { computeCliManifestDigest } from './safety/cli-manifest-digest';
import { formatCliTarget, hasCliFlag, readCliFlag, type CliTarget } from './safety/cli-target';
import type { ConfigVersionRecord } from '../modules/config-versioning/to-config-version-response';

/*
  W3.67 (`BA-config-versioning-15`): snapshots have a fingerprint now, but the rows that
  existed before the column did do not. This CLI is the missing half of the migration:
  it fills the hash for those rows (and nothing else), and it can verify the whole table
  without loading it.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots verify
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots backfill [--dry-run]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots backfill --apply ... [--limit 200] [--operation-id <uuid>]

  `backfill` only writes rows whose `snapshotHash` is null; a row that already carries a
  hash is never rewritten, so running it twice is a no-op. A **mismatch** is never
  "fixed" - the old hash is the evidence that the content moved, and overwriting it would
  destroy that evidence. It is reported and the exit code says so.

  Exit codes: 0 ok, 1 corrupt snapshot found, 2 usage error.
*/

export type SnapshotIntegrityReport = {
  readonly checked: number;
  readonly ok: number;
  readonly untracked: number;
  readonly corrupt: number;
  readonly corruptVersions: readonly number[];
};

type IntegrityRow = Pick<
  ConfigVersionRecord,
  'id' | 'version' | 'snapshot' | 'snapshotHash' | 'snapshotBytes'
>;

export function readSnapshotIntegrityState(
  row: IntegrityRow,
): ConfigSnapshotIntegrityState {
  return readConfigSnapshotIntegrityState(row);
}

export function summariseSnapshotIntegrity(
  rows: readonly IntegrityRow[],
): SnapshotIntegrityReport {
  const counts = { ok: 0, untracked: 0, corrupt: 0 };
  const corruptVersions: number[] = [];
  for (const row of rows) {
    const state = readSnapshotIntegrityState(row);
    counts[state] += 1;
    if (state === 'corrupt') corruptVersions.push(row.version);
  }
  return {
    checked: rows.length,
    ok: counts.ok,
    untracked: counts.untracked,
    corrupt: counts.corrupt,
    corruptVersions,
  };
}

export function formatSnapshotIntegrityReport(
  report: SnapshotIntegrityReport,
): string[] {
  const lines = [
    `checked=${report.checked} ok=${report.ok} untracked=${report.untracked} corrupt=${report.corrupt}`,
  ];
  if (report.corrupt > 0) {
    lines.push(
      `CORRUPT versions: ${report.corruptVersions.join(', ')} - the stored JSON no longer matches its recorded hash; these rows will be refused by the API.`,
    );
  }
  if (report.untracked > 0) {
    lines.push(
      `${report.untracked} snapshot(s) predate the hash column; run \`backfill\` to fingerprint them.`,
    );
  }
  return lines;
}

/** A row whose fingerprint still has to be computed from its content. */
export function needsBackfill(row: IntegrityRow): boolean {
  return row.snapshotHash === null || row.snapshotHash === undefined;
}


const batchSize = 200;
const snapshotBackfillCommand = 'config-version-snapshots';
const snapshotBackfillOperationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
type SnapshotBackfillStore = Pick<Prisma.TransactionClient, 'configVersion'>;

type SnapshotBackfillOperationResult = Readonly<{
  readonly status: 'COMPLETED' | 'FAILED';
  readonly snapshot: CliOperationCheckpointSnapshot;
  readonly backfilled: number;
}>;

function snapshotBackfillError(code: string): never {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  throw error;
}

export function normalizeSnapshotBackfillOperationId(value: string | null): string {
  const operationId = value ?? randomUUID();
  if (!snapshotBackfillOperationIdPattern.test(operationId)) {
    throw new Error('CLI_CHECKPOINT_OPERATION_ID_INVALID');
  }
  return operationId.toLowerCase();
}

export function snapshotBackfillInputDigest(pageSize: number): string {
  return computeCliManifestDigest({
    action: 'config-version-snapshot-backfill',
    pageSize,
    selector: 'all-config-versions-by-version-v1',
  });
}

function snapshotBackfillAfterVersion(boundary: CliOperationStateBoundary): number | null {
  const keys = Object.keys(boundary.cursor);
  if (keys.length === 0) return null;
  const afterVersion = boundary.cursor.afterVersion;
  if (keys.length !== 1 || !Number.isSafeInteger(afterVersion) || (afterVersion as number) < 0) {
    snapshotBackfillError('CLI_CHECKPOINT_CURSOR_INVALID');
  }
  return afterVersion as number;
}

async function listSnapshotBackfillBatch(
  store: SnapshotBackfillStore,
  boundary: CliOperationStateBoundary,
  pageSize: number,
): Promise<IntegrityRow[]> {
  const afterVersion = snapshotBackfillAfterVersion(boundary);
  return store.configVersion.findMany({
    where: afterVersion === null ? {} : { version: { gt: afterVersion } },
    orderBy: { version: 'asc' },
    take: pageSize,
    select: { id: true, version: true, snapshot: true, snapshotHash: true, snapshotBytes: true },
  });
}

function assertSnapshotBackfillBudget(input: {
  readonly databaseStats?: () => CliCommandAuditStats;
  readonly budget?: ReturnType<typeof cliBudgetFor>;
}): void {
  if (input.databaseStats === undefined || input.budget === undefined) return;
  const stats = input.databaseStats();
  if (stats.elapsedMs > input.budget.maxRuntimeMs || stats.statements > input.budget.maxStatements) {
    const error = new Error('CLI_EXECUTION_BUDGET_EXCEEDED') as Error & { code: string };
    error.code = 'CLI_EXECUTION_BUDGET_EXCEEDED';
    throw error;
  }
}

/**
 * Backfill legacy snapshot hashes through the W1.17 store. The state digest is a
 * bounded manifest of the next version-keyset page (actual content SHA-256 plus
 * stored integrity metadata), so resume detects drift in work still ahead without
 * loading or hashing the entire table for every chunk. Each page's CAS updates,
 * durable cursor/event and audit evidence commit in the same transaction.
 */
export async function runCheckpointedSnapshotBackfill(input: {
  readonly client: PrismaClient;
  readonly operationId: string;
  readonly target: Pick<CliTarget, 'environment' | 'fingerprint'>;
  readonly audit: CliOperationAuditContext;
  readonly pageSize: number;
  readonly budget?: ReturnType<typeof cliBudgetFor>;
  readonly databaseStats?: () => CliCommandAuditStats;
}): Promise<SnapshotBackfillOperationResult> {
  const pageSize = assertCliPageSize(snapshotBackfillCommand, input.pageSize, cliBudgetFor(snapshotBackfillCommand));
  const identity = {
    operationId: normalizeSnapshotBackfillOperationId(input.operationId),
    command: snapshotBackfillCommand,
    commandVersion: cliCommandVersionFor(snapshotBackfillCommand),
    target: input.target,
    inputManifestDigest: snapshotBackfillInputDigest(pageSize),
  };
  const readCurrentStateManifest = async (
    transaction: Prisma.TransactionClient,
    boundary: CliOperationStateBoundary,
  ) => {
    const rows = await listSnapshotBackfillBatch(transaction, boundary, pageSize);
    return rows.map((row) => {
      const actual = computeConfigSnapshotIntegrity(row.snapshot);
      return {
        version: row.version,
        snapshotHash: row.snapshotHash,
        snapshotBytes: row.snapshotBytes,
        actualHash: actual.hash,
        actualBytes: actual.bytes,
      };
    });
  };
  const claim = () => claimCliOperation(input.client, {
    ...identity,
    readCurrentStateManifest,
    audit: input.audit,
  });

  let acquired = await claim();
  if (acquired.kind === 'completed') {
    return {
      status: 'COMPLETED',
      snapshot: acquired.snapshot,
      backfilled: acquired.snapshot.counts.backfilled ?? 0,
    };
  }

  for (;;) {
    assertSnapshotBackfillBudget(input);
    const lease = acquired.lease;
    const afterVersion = snapshotBackfillAfterVersion(lease.snapshot);
    const next = await input.client.configVersion.findFirst({
      where: afterVersion === null ? {} : { version: { gt: afterVersion } },
      orderBy: { version: 'asc' },
      select: { version: true },
    });
    assertSnapshotBackfillBudget(input);

    if (next === null) {
      const counts = lease.snapshot.counts;
      if ((counts.corrupt ?? 0) > 0) {
        const failed = await failCliOperation(input.client, lease, 'CONFIG_SNAPSHOT_CORRUPT');
        return {
          status: 'FAILED',
          snapshot: failed,
          backfilled: failed.counts.backfilled ?? 0,
        };
      }
      const completed = await completeCliOperation(input.client, lease, async (_transaction, current) => ({
        counts: current.counts,
        result: undefined,
      }));
      assertSnapshotBackfillBudget(input);
      return {
        status: 'COMPLETED',
        snapshot: completed.snapshot,
        backfilled: completed.snapshot.counts.backfilled ?? 0,
      };
    }

    await commitCliOperationCheckpoint(input.client, lease, async (transaction, current) => {
      const boundary: CliOperationStateBoundary = {
        checkpointSequence: current.checkpointSequence,
        cursor: current.cursor,
        progress: current.progress,
        counts: current.counts,
      };
      const rows = await listSnapshotBackfillBatch(transaction, boundary, pageSize);
      if (rows.length === 0) snapshotBackfillError('CLI_SNAPSHOT_BACKFILL_STATE_CHANGED');

      const report = summariseSnapshotIntegrity(rows);
      let backfilled = 0;
      for (const row of rows) {
        if (!needsBackfill(row)) continue;
        const integrity = computeConfigSnapshotIntegrity(row.snapshot);
        const updated = await transaction.configVersion.updateMany({
          where: {
            id: row.id,
            snapshotHash: null,
            snapshot: { equals: row.snapshot as Prisma.InputJsonValue },
          },
          data: { snapshotHash: integrity.hash, snapshotBytes: integrity.bytes },
        });
        if (updated.count === 1) {
          backfilled += 1;
          continue;
        }
        const latest = await transaction.configVersion.findUnique({
          where: { id: row.id },
          select: { snapshot: true, snapshotHash: true, snapshotBytes: true },
        });
        if (latest === null
          || latest.snapshotHash !== integrity.hash
          || readSnapshotIntegrityState({ ...row, ...latest }) !== 'ok'
          || latest.snapshotBytes !== integrity.bytes) {
          snapshotBackfillError('CLI_SNAPSHOT_BACKFILL_CONCURRENT_CHANGE');
        }
        // A concurrent writer completed the same immutable hash; count the row as
        // settled but never overwrite its already-recorded evidence.
        backfilled += 1;
      }

      const last = rows[rows.length - 1]!;
      const previousCounts = current.counts;
      return {
        cursor: { afterVersion: last.version },
        progress: current.progress + rows.length,
        counts: {
          checked: (previousCounts.checked ?? 0) + report.checked,
          ok: (previousCounts.ok ?? 0) + report.ok,
          untracked: (previousCounts.untracked ?? 0) + report.untracked,
          corrupt: (previousCounts.corrupt ?? 0) + report.corrupt,
          backfilled: (previousCounts.backfilled ?? 0) + backfilled,
        },
        result: { rows: rows.length },
      };
    });
    assertSnapshotBackfillBudget(input);

    acquired = await claim();
    if (acquired.kind === 'completed') {
      return {
        status: 'COMPLETED',
        snapshot: acquired.snapshot,
        backfilled: acquired.snapshot.counts.backfilled ?? 0,
      };
    }
  }
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = argv[0];
  if (command !== 'verify' && command !== 'backfill') {
    console.error('Usage: config-version-snapshots verify --environment <env> | backfill --environment <env> [--apply ...] [--operation-id <uuid> to resume]');
    return 2;
  }
  const invocation = resolveCliInvocation({
    command: 'config-version-snapshots',
    argv: argv.slice(1),
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['limit', 'dry-run', 'operation-id'],
    supportsApply: command === 'backfill',
    supportsRemove: false,
  });
  const localArgv = argv.slice(1);
  const explicitDryRun = hasCliFlag(localArgv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const operationIdArgument = readCliFlag(localArgv, 'operation-id');
  if (operationIdArgument !== null && (!invocation.apply || command !== 'backfill')) {
    throw new Error('CLI_OPERATION_ID_REQUIRES_APPLY_BACKFILL');
  }
  const operationId = invocation.apply ? normalizeSnapshotBackfillOperationId(operationIdArgument) : null;
  const budget = cliBudgetFor('config-version-snapshots');
  const rawLimit = readCliFlag(localArgv, 'limit');
  const limit = rawLimit === null ? batchSize : Number(rawLimit);
  const pageSize = assertCliPageSize('config-version-snapshots', limit, budget);
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const { prisma: client, stats } = createCliPrismaClient({ connectionString, command: 'config-version-snapshots', budget, env });
  const repository = new ConfigVersioningRepository(client as unknown as PrismaService);
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  const scan = async () => {
    let afterId: string | null = null;
    const report = { checked: 0, ok: 0, untracked: 0, corrupt: 0, corruptVersions: [] as number[] };
    let backfilled = 0;
    for (;;) {
      const rows = await repository.listIntegrityBatch({ afterId, limit: pageSize });
      if (rows.length === 0) break;
      const batch = summariseSnapshotIntegrity(rows);
      report.checked += batch.checked;
      report.ok += batch.ok;
      report.untracked += batch.untracked;
      report.corrupt += batch.corrupt;
      report.corruptVersions.push(...batch.corruptVersions);

      if (command === 'backfill') {
        backfilled += rows.filter((row) => needsBackfill(row)).length;
      }
      afterId = rows[rows.length - 1]!.id;
      if (rows.length < pageSize) break;
    }
    return { report, backfilled };
  };

  try {
    let result: Awaited<ReturnType<typeof scan>>;
    let checkpointStatus: 'COMPLETED' | 'FAILED' | null = null;
    if (command === 'backfill' && invocation.apply) {
      if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null || operationId === null) {
        throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
      }
      const operatorUserId = await resolveCliOperatorId(client as unknown as CliOperatorClient, invocation.operatorEmail);
      console.error(`checkpoint operation: ${operationId}; reuse with --operation-id ${operationId} to resume`);
      const checkpointed = await runCheckpointedSnapshotBackfill({
        client,
        operationId,
        target: invocation.target,
        audit: {
          mode: 'apply',
          operatorUserId,
          reason: invocation.reason,
          confirmation: invocation.confirmation,
        },
        pageSize,
        budget,
        databaseStats: stats,
      });
      checkpointStatus = checkpointed.status;
      const current = await scan();
      result = { report: current.report, backfilled: checkpointed.backfilled };
    } else {
      result = await scan();
    }
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    for (const line of formatSnapshotIntegrityReport(result.report)) console.log(line);
    if (command === 'backfill') {
      console.log(
        invocation.apply
          ? `fingerprinted ${result.backfilled} snapshot(s).`
          : `[dry-run] would fingerprint ${result.backfilled} snapshot(s); nothing written.`,
      );
      if (!invocation.apply) {
        console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}" [--operation-id <uuid> for explicit resume]`);
        console.log('Apply prints a generated operation ID when omitted; reuse the same operation ID and --limit to resume after a restart.');
      }
    }
    return result.report.corrupt > 0 || checkpointStatus === 'FAILED' ? 1 : 0;
  } finally {
    await client.$disconnect();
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
