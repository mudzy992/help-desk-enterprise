import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import {
  buildChangeLogCheckpoint,
  checkpointStartHeads,
  isCoveredByCheckpoint,
  readChangeLogCheckpointHeads,
  type ChangeLogCheckpointHead,
} from '../modules/change-log/change-log-checkpoint';
import {
  verifyChangeLogChain,
  type ChangeLogChainRecord,
  type ChangeLogChainVerification,
} from '../modules/change-log/verify-change-log-chain';

/*
  W3.72 (`BA-clog-08`): the verification job, as a command an operator can run and
  cron can watch.

    node dist/src/cli/change-log-integrity.js verify [--partition=<p>] [--checkpoint=<id>|latest] [--json]
    node dist/src/cli/change-log-integrity.js checkpoint [--note="..."]

  `verify` walks the log in chain order and reports the **first** row that no
  longer links or no longer hashes to its own content. It never "repairs"
  anything: a mismatch is the evidence that something moved, and rewriting the
  hash would destroy exactly that. `checkpoint` publishes the current head of each
  partition, which is what lets a later verification continue after retention has
  legitimately removed old rows.

  Exit codes: 0 intact, 2 a break was found, 1 the command could not run.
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

type IntegrityClient = {
  readonly changeLog: {
    findMany: (args: Record<string, unknown>) => Promise<readonly ChangeLogIntegrityRow[]>;
  };
  readonly changeLogCheckpoint: {
    findFirst: (args: Record<string, unknown>) => Promise<
      | {
          readonly id: string;
          readonly createdAt: Date;
          readonly rowCount: number;
          readonly partitionHeads: unknown;
          readonly headsDigest: string;
          readonly note: string | null;
        }
      | null
    >;
    create: (args: { readonly data: Record<string, unknown> }) => Promise<unknown>;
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
    requested === 'latest'
      ? { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, partitionHeads: true } }
      : { where: { id: requested }, select: { id: true, partitionHeads: true } },
  );
  if (record === null) throw new Error(`checkpoint ${requested} ne postoji`);
  return { id: record.id, heads: readChangeLogCheckpointHeads(record.partitionHeads) };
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
  let heads: Record<string, string> = checkpoint === null ? {} : checkpointStartHeads(checkpoint.heads);
  const startedPartitions = new Set<string>();
  let checked = 0;
  let legacy = 0;
  let sealed = 0;
  let cursor: string | undefined;
  let lastRow: ChangeLogIntegrityRow | undefined;

  for (;;) {
    const rows = await client.changeLog.findMany({
      where: {
        ...(options.partition === undefined ? {} : { chainPartition: options.partition }),
      },
      orderBy: [{ chainPartition: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: rowSelect,
      take: batchSize,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    if (rows.length === 0) break;

    const fresh = checkpoint === null
      ? rows
      : rows.filter((row) => !isCoveredByCheckpoint(row, checkpoint.heads));
    if (fresh.length > 0) {
      for (const row of fresh) {
        const hashed = row.hashVersion > 0 && row.hash !== null && row.previousHash !== null;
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
              reason: 'LEGACY_AFTER_CHAIN',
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
        start: { partitionHeads: heads, ...(checkpoint === null ? {} : { checkpointId: checkpoint.id }) },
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
  options: { readonly note?: string; readonly partition?: string; readonly batchSize?: number } = {},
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
        ...(options.partition === undefined ? {} : { chainPartition: options.partition }),
      },
      orderBy: [{ chainPartition: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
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
      partitionHeads: checkpoint.partitionHeads as unknown as Record<string, unknown>,
      headsDigest: checkpoint.headsDigest,
      note: checkpoint.note ?? null,
    },
  });
  const id = (created as { id?: string } | undefined)?.id ?? 'unknown';
  return { id, rowCount, heads: checkpoint.partitionHeads as Record<string, ChangeLogCheckpointHead>, headsDigest: checkpoint.headsDigest };
}

export function formatVerifyReport(report: ChangeLogVerifyReport): readonly string[] {
  if (!report.ok) {
    const failure = report.failure;
    return [
      `✗ change log chain: PREKINUTA (${failure?.reason ?? 'UNKNOWN'})`,
      `  red: ${failure?.recordId ?? '?'} particija=${failure?.partition ?? '?'} pozicija=${failure?.position ?? '?'}`,
      failure?.expectedHash === undefined
        ? '  očekivano: —'
        : `  očekivano=${failure.expectedHash} nađeno=${failure.actualHash ?? '?'}`,
      `  provjereno prije prekida: ${report.checked}, legacy: ${report.legacy}, sealed: ${report.sealed}`,
    ];
  }
  return [
    `✓ change log chain: ${report.checked} redova provjereno, ${report.partitions} particija, ` +
      `${report.legacy} legacy, ${report.sealed} sealed` +
      (report.checkpointId === null ? '' : `, od checkpointa ${report.checkpointId}`),
    ...Object.keys(report.heads)
      .sort((left, right) => left.localeCompare(right))
      .map((partition) => `  ${partition}: ${report.heads[partition]}`),
  ];
}

function parseOptions(argv: readonly string[]): {
  readonly command: string;
  readonly flags: ReadonlyMap<string, string | true>;
} {
  const [command = '', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (const argument of rest) {
    if (!argument.startsWith('--')) continue;
    const [name, value] = argument.slice(2).split('=', 2);
    flags.set(name, value ?? true);
  }
  return { command, flags };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { command, flags } = parseOptions(argv);
  if (command !== 'verify' && command !== 'checkpoint') {
    console.error(
      'upotreba: change-log-integrity.js verify [--partition=<p>] [--checkpoint=<id>|latest] [--json]\n' +
        '         change-log-integrity.js checkpoint [--note="..."] [--json]',
    );
    return 2;
  }
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? '' }),
  }) as unknown as IntegrityClient;

  try {
    if (command === 'verify') {
      const report = await verifyChangeLog(client, {
        ...(typeof flags.get('partition') === 'string'
          ? { partition: flags.get('partition') as string }
          : {}),
        ...(typeof flags.get('checkpoint') === 'string'
          ? { checkpointId: flags.get('checkpoint') as string }
          : {}),
      });
      if (flags.get('json') === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatVerifyReport(report)) console.log(line);
      return report.ok ? 0 : 2;
    }

    const written = await writeChangeLogCheckpoint(client, {
      ...(typeof flags.get('note') === 'string' ? { note: flags.get('note') as string } : {}),
    });
    if (flags.get('json') === true) console.log(JSON.stringify(written, null, 2));
    else {
      console.log(
        `✓ checkpoint ${written.id}: ${written.rowCount} redova, digest ${written.headsDigest}`,
      );
      for (const partition of Object.keys(written.heads).sort((left, right) => left.localeCompare(right))) {
        console.log(`  ${partition}: ${written.heads[partition].hash}`);
      }
    }
    return 0;
  } finally {
    await (client as unknown as { $disconnect: () => Promise<void> }).$disconnect();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
}
