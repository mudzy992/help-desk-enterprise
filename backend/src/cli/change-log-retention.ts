import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import {
  countChangeLogsDueForRetention,
  dueChangeLogEntityTypes,
  purgeSealedChangeLogs,
  resolveChangeLogLegalHoldEntityIds,
  sealChangeLogsForRetention,
  type ChangeLogRetentionScope,
} from '../modules/change-log/change-log-retention';
import {
  assessChangeLogStorage,
  readChangeLogStorageBudget,
  readChangeLogStorageReport,
} from '../modules/change-log/change-log-storage-report';

/*
  W3.76 (`BA-clog-12`): the change-log lifecycle, as a command an operator runs.

    node dist/src/cli/change-log-retention.js preview --days=730 [--entity-types=a,b]
    node dist/src/cli/change-log-retention.js seal    --days=730 [--entity-types=a,b] [--take=500]
    node dist/src/cli/change-log-retention.js purge   --days=730 [--entity-types=a,b] [--checkpoint=<id>]
    node dist/src/cli/change-log-retention.js storage

  `seal` removes the content of rows whose period has passed and keeps the rows —
  that is the retention decision. `purge` deletes sealed rows, and only rows a
  published checkpoint covers: a deletion the chain cannot account for is
  indistinguishable from tampering, so the command refuses instead of guessing.
  `storage` compares the measured size with the budget from
  `CHANGE_LOG_STORAGE_MAX_ROWS` / `CHANGE_LOG_STORAGE_MAX_BYTES`.

  Exit codes: 0 done, 2 refused or over budget, 1 the command could not run.
*/

type RetentionCliClient = {
  readonly changeLog: {
    findMany: (args: Record<string, unknown>) => Promise<
      readonly { id: string; entityType: string; entityId: string; createdAt: Date }[]
    >;
    count: (args: { readonly where: Record<string, unknown> }) => Promise<number>;
    updateMany: (args: {
      readonly where: Record<string, unknown>;
      readonly data: Record<string, unknown>;
    }) => Promise<{ readonly count: number }>;
    deleteMany: (args: { readonly where: Record<string, unknown> }) => Promise<unknown>;
  };
  readonly changeLogCheckpoint: {
    findFirst: (args: Record<string, unknown>) => Promise<
      { readonly id: string; readonly partitionHeads: unknown } | null
    >;
  };
  readonly ticket: { findMany: (args: Record<string, unknown>) => Promise<readonly { id: string }[]> };
  readonly user: { findMany: (args: Record<string, unknown>) => Promise<readonly { id: string }[]> };
  readonly $executeRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<number>;
  readonly $queryRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<readonly unknown[]>;
  readonly $transaction: (callback: (client: unknown) => Promise<unknown>) => Promise<unknown>;
  readonly $disconnect: () => Promise<void>;
};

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

function flag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function scopeFromFlags(flags: ReadonlyMap<string, string | true>): ChangeLogRetentionScope | null {
  const days = Number(flag(flags, 'days') ?? '');
  if (!Number.isFinite(days) || days <= 0) return null;
  const now = new Date();
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const named = flag(flags, 'entity-types');
  const entityTypes =
    named === undefined
      ? dueChangeLogEntityTypes(cutoff, now)
      : named
          .split(',')
          .map((type) => type.trim())
          .filter((type) => type !== '');
  const take = Number(flag(flags, 'take') ?? '500');
  return { entityTypes, cutoff, take };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { command, flags } = parseOptions(argv);
  if (!['preview', 'seal', 'purge', 'storage'].includes(command)) {
    console.error(
      'upotreba: change-log-retention.js preview --days=<n> [--entity-types=a,b]\n' +
        '         change-log-retention.js seal    --days=<n> [--entity-types=a,b] [--take=<n>]\n' +
        '         change-log-retention.js purge   --days=<n> [--entity-types=a,b] [--checkpoint=<id>]\n' +
        '         change-log-retention.js storage',
    );
    return 2;
  }

  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? '' }),
  }) as unknown as RetentionCliClient;

  try {
    if (command === 'storage') {
      const report = await readChangeLogStorageReport(client);
      const assessment = assessChangeLogStorage(report, readChangeLogStorageBudget(process.env));
      if (flags.get('json') === true) {
        console.log(JSON.stringify({ report, assessment }, null, 2));
      } else {
        console.log(
          `change log: ${report.rows} redova, ${report.bytes} bajtova, ${report.sealedRows} sealed, ` +
            `najveći diff ${report.largestDiffBytes} B`,
        );
        for (const row of report.byEntityType) {
          console.log(`  ${row.entityType}: ${row.rows} redova, ${row.bytes} B, ${row.sealedRows} sealed`);
        }
        for (const line of assessment.exceeded) console.error(`✗ budžet: ${line}`);
      }
      return assessment.withinBudget ? 0 : 2;
    }

    const scope = scopeFromFlags(flags);
    if (scope === null) {
      console.error('--days=<n> je obavezan: period se ne pretpostavlja.');
      return 2;
    }
    if (scope.entityTypes.length === 0) {
      console.error('nijedna entity klasa nije due za taj period; koristi --days ili --entity-types.');
      return 2;
    }
    const heldEntityIds = await resolveChangeLogLegalHoldEntityIds(client);
    const scoped = { ...scope, heldEntityIds };

    if (command === 'preview') {
      const due = await countChangeLogsDueForRetention(client, scoped);
      console.log(
        `due: ${due} redova u ${scope.entityTypes.length} klasa prema ${scope.cutoff.toISOString()}` +
          ` (${heldEntityIds.length} subjekata pod legal hold-om je izuzeto)`,
      );
      return 0;
    }

    if (command === 'seal') {
      const sealed = await sealChangeLogsForRetention(client, scoped);
      console.log(
        `sealed: ${sealed.sealed} redova` +
          (sealed.oldestAt === null ? '' : ` (${sealed.oldestAt.toISOString()} – ${sealed.newestAt?.toISOString()})`),
      );
      return 0;
    }

    const checkpointId = flag(flags, 'checkpoint');
    const purged = await purgeSealedChangeLogs(client, {
      ...scoped,
      ...(checkpointId === undefined ? {} : { checkpointId }),
    });
    console.log(`purged: ${purged.purged} redova, checkpoint ${purged.checkpointId}`);
    return 0;
  } finally {
    await client.$disconnect();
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
