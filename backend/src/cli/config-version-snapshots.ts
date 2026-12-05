import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import type { PrismaService } from '../common/prisma/prisma.service';
import {
  computeConfigSnapshotIntegrity,
  readConfigSnapshotIntegrityState,
  type ConfigSnapshotIntegrityState,
} from '../modules/config-versioning/config-snapshot-integrity';
import { ConfigVersioningRepository } from '../modules/config-versioning/config-versioning.repository';
import type { ConfigVersionRecord } from '../modules/config-versioning/to-config-version-response';

/*
  W3.67 (`BA-config-versioning-15`): snapshots have a fingerprint now, but the rows that
  existed before the column did do not. This CLI is the missing half of the migration:
  it fills the hash for those rows (and nothing else), and it can verify the whole table
  without loading it.

    node dist/src/cli/config-version-snapshots.js verify
    node dist/src/cli/config-version-snapshots.js backfill [--dry-run]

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

function readArgument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value === undefined || value.startsWith('--') ? undefined : value;
}
const hasFlag = (name: string) => process.argv.includes(`--${name}`);

const batchSize = 200;

async function main(): Promise<number> {
  const command = process.argv[2];
  if (command !== 'verify' && command !== 'backfill') {
    console.error(
      'Usage: config-version-snapshots verify | backfill [--dry-run]',
    );
    return 2;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is required');
    return 2;
  }
  const batchLimit = Number(readArgument('limit'));
  const limit = Number.isInteger(batchLimit) && batchLimit > 0 ? batchLimit : batchSize;
  const dryRun = hasFlag('dry-run');

  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
  const repository = new ConfigVersioningRepository(
    client as unknown as PrismaService,
  );
  let afterId: string | null = null;
  const report = { checked: 0, ok: 0, untracked: 0, corrupt: 0, corruptVersions: [] as number[] };
  let backfilled = 0;
  try {
    for (;;) {
      const rows = await repository.listIntegrityBatch({ afterId, limit });
      if (rows.length === 0) break;
      const batch = summariseSnapshotIntegrity(rows);
      report.checked += batch.checked;
      report.ok += batch.ok;
      report.untracked += batch.untracked;
      report.corrupt += batch.corrupt;
      report.corruptVersions.push(...batch.corruptVersions);

      if (command === 'backfill' && !dryRun) {
        for (const row of rows) {
          if (!needsBackfill(row)) continue;
          const integrity = computeConfigSnapshotIntegrity(row.snapshot);
          // Conditional update: a concurrent activation or a second operator running
          // this command must not both win, and neither may overwrite a hash.
          if (await repository.setSnapshotIntegrity(row.id, integrity)) {
            backfilled += 1;
          }
        }
      } else if (command === 'backfill') {
        backfilled += rows.filter((row) => needsBackfill(row)).length;
      }
      afterId = rows[rows.length - 1]!.id;
    }
  } finally {
    await client.$disconnect();
  }

  for (const line of formatSnapshotIntegrityReport(report)) console.log(line);
  if (command === 'backfill') {
    console.log(
      dryRun
        ? `[dry-run] would fingerprint ${backfilled} snapshot(s); nothing written.`
        : `fingerprinted ${backfilled} snapshot(s).`,
    );
  }
  return report.corrupt > 0 ? 1 : 0;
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
