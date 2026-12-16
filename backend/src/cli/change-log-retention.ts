import 'dotenv/config';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag } from './safety/cli-target';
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

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention preview --days=730 [--entity-types=a,b]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention seal --days=730 [--entity-types=a,b] [--take=500]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention purge --days=730 [--entity-types=a,b] [--checkpoint=<id>]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention storage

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
  const valueFlags = new Set(['days', 'entity-types', 'take', 'checkpoint']);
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

function flag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function scopeFromFlags(flags: ReadonlyMap<string, string | true>): ChangeLogRetentionScope | null {
  const days = Number(flag(flags, 'days') ?? '');
  if (!Number.isSafeInteger(days) || days <= 0) return null;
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

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const { command, flags } = parseOptions(argv);
  if (!['preview', 'seal', 'purge', 'storage'].includes(command)) {
    console.error(
      'upotreba: change-log-retention.js preview --environment=<env> --days=<n> [--entity-types=a,b]\n' +
        '         change-log-retention.js seal --environment=<env> --days=<n> [--take=<n>] [--apply --reason ... --operator ... --confirm ...]\n' +
        '         change-log-retention.js purge --environment=<env> --days=<n> [--checkpoint=<id>] [--apply --reason ... --operator ... --confirm ...]\n' +
        '         change-log-retention.js storage --environment=<env>',
    );
    return 2;
  }
  const writes = command === 'seal' || command === 'purge';
  const invocation = resolveCliInvocation({
    command: 'change-log-retention',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['days', 'entity-types', 'take', 'checkpoint', 'json', 'dry-run'],
    supportsApply: writes,
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const budget = cliBudgetFor('change-log-retention');
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const { prisma, stats } = createCliPrismaClient({ connectionString, command: 'change-log-retention', budget, env });
  const client = prisma as unknown as RetentionCliClient;
  const assertBudget = () => {
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) {
      throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    }
  };

  try {
    if (command === 'storage') {
      const report = await readChangeLogStorageReport(client);
      const assessment = assessChangeLogStorage(report, readChangeLogStorageBudget(env));
      assertBudget();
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
    assertCliPageSize('change-log-retention', scope.take, budget);
    if (scope.entityTypes.length === 0) {
      console.error('nijedna entity klasa nije due za taj period; koristi --days ili --entity-types.');
      return 2;
    }
    const heldEntityIds = await resolveChangeLogLegalHoldEntityIds(client);
    const scoped = { ...scope, heldEntityIds };

    if (command === 'preview' || (writes && !invocation.apply)) {
      const due = await countChangeLogsDueForRetention(client, scoped);
      assertBudget();
      console.log(
        `due: ${due} redova u ${scope.entityTypes.length} klasa prema ${scope.cutoff.toISOString()}` +
          ` (${heldEntityIds.length} subjekata pod legal hold-om je izuzeto)`,
      );
      if (writes) {
        const verb = command === 'seal' ? 'seal' : 'purge';
        console.log(`Dry run: no rows ${verb}ed; maximum batch=${scope.take}.`);
        console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
      }
      return 0;
    }

    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const auditClient = prisma as unknown as CliAuditClient;
    if (command === 'seal') {
      const sealed = await runCliCommandWithAudit<Awaited<ReturnType<typeof sealChangeLogsForRetention>>>(
        auditClient,
        {
          command: 'change-log-retention',
          target: invocation.target,
          reason: invocation.reason,
          operatorEmail: invocation.operatorEmail,
          confirmation: invocation.confirmation,
          budget,
          databaseStats: stats,
          summarize: (result) => ({ outcome: 'completed', counts: { sealed: result.sealed } }),
        },
        () => sealChangeLogsForRetention(client, scoped),
      );
      assertBudget();
      console.log(
        `sealed: ${sealed.sealed} redova` +
          (sealed.oldestAt === null ? '' : ` (${sealed.oldestAt.toISOString()} – ${sealed.newestAt?.toISOString()})`),
      );
      return 0;
    }

    const checkpointId = flag(flags, 'checkpoint');
    const purged = await runCliCommandWithAudit<Awaited<ReturnType<typeof purgeSealedChangeLogs>>>(
      auditClient,
      {
        command: 'change-log-retention',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (result) => ({ outcome: 'completed', counts: { purged: result.purged } }),
      },
      () => purgeSealedChangeLogs(client, {
        ...scoped,
        ...(checkpointId === undefined ? {} : { checkpointId }),
      }),
    );
    assertBudget();
    console.log(`purged: ${purged.purged} redova, checkpoint ${purged.checkpointId}`);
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
