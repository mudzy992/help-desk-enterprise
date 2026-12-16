import 'dotenv/config';
import { closeRedisClient } from '../common/redis/close-redis-client';
import { createRedisClient } from '../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../common/redis/load-redis-configuration';
import type { PrismaService } from '../common/prisma/prisma.service';
import { AssetAccessService } from '../modules/assets/asset-access.service';
import { AssetError } from '../modules/assets/assets.constants';
import { AssetDirectorySyncService, type DirectorySyncReport } from '../modules/assets/directory/asset-directory-sync.service';
import { DirectoryBackoff } from '../modules/directory-sync/ldaps/directory-backoff';
import { LdapsSyncConfigurationLoader } from '../modules/directory-sync/ldaps/ldaps-sync-configuration.loader';
import { applicationSettings } from '../modules/settings/definitions/application-settings';
import { createSettingsRegistry } from '../modules/settings/registry/create-settings-registry';
import { SettingsService } from '../modules/settings/settings.service';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget } from './safety/cli-target';

/*
  Paket 3.2 (§12): AD computers → CMDB from the server, through the same domain
  service as the scheduled job and admin UI. The default is a read-only preview;
  --apply needs a target-bound confirmation and active administrator. LDAP,
  Redis and domain effects keep their independent checkpoint/backoff semantics.
*/

const command = 'assets-directory-sync';

function print(report: DirectorySyncReport, verbose: boolean) {
  console.log(`${report.dryRun ? 'DRY RUN — nothing written' : 'APPLIED'} (DC ${report.domainController ?? '-'}, ${report.durationMs} ms)`);
  console.log(`Totals: ${JSON.stringify(report.totals)}`);
  if (report.applied) console.log(`Written: ${JSON.stringify(report.applied)}`);
  if (report.missingGuardTripped) {
    console.log(`Missing-guard tripped: ${report.wouldFlagMissing} computers would be flagged "not in AD" — nothing flagged. Check the base DN / filter.`);
  }
  for (const conflict of report.conflicts.slice(0, verbose ? 200 : 20)) {
    console.log(`  conflict: ${conflict.name} — assigned ${conflict.assignedUser ?? conflict.assignedUserId}, AD suggests ${conflict.suggestedUser ?? conflict.suggestedUserId} (${conflict.matchedBy})`);
  }
  for (const skip of report.skipped.slice(0, verbose ? 200 : 20)) console.log(`  skipped: ${skip.name} (${skip.reason})`);
  if (verbose) for (const item of report.preview) console.log(`  ${item.action}: ${item.name}${item.changes.length ? ` [${item.changes.join(', ')}]` : ''}`);
}

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['dry-run', 'verbose'],
    supportsRemove: false,
  });
  const explicitDryRun = argv.includes('--dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const dryRun = !invocation.apply;
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  if (invocation.apply && (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null)) {
    throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
  }

  const budget = cliBudgetFor(command);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  const redis = createRedisClient(loadRedisConfiguration(env));
  redis.on('error', (error: Error) => {
    console.warn(`asset_directory_sync_redis_error type=${error.name}`);
  });
  const database = prisma as unknown as PrismaService;
  const settings = new SettingsService(createSettingsRegistry(applicationSettings), database);
  const service = new AssetDirectorySyncService(
    database,
    new AssetAccessService(database, settings),
    new LdapsSyncConfigurationLoader(settings),
    new DirectoryBackoff(),
    redis,
  );
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    const run = async (operatorUserId: string | null) => service.run({
      dryRun,
      actorUserId: operatorUserId,
      trigger: 'cli',
      ...(invocation.apply && invocation.reason !== null ? { reason: sanitizeCliReason(invocation.reason) } : {}),
    });
    let report: DirectorySyncReport;
    if (invocation.apply) {
      report = await runCliCommandWithAudit<DirectorySyncReport>(
        prisma as unknown as CliAuditClient,
        {
          command,
          target: invocation.target,
          reason: invocation.reason,
          operatorEmail: invocation.operatorEmail,
          confirmation: invocation.confirmation,
          budget,
          databaseStats: stats,
          summarize: (result) => ({
            outcome: result.conflicts.length > 0 || result.skipped.length > 0 || result.missingGuardTripped ? 'failed' : 'completed',
            counts: {
              created: result.applied?.created ?? 0,
              updated: result.applied?.updated ?? 0,
              conflicts: result.conflicts.length,
              skipped: result.skipped.length,
            },
          }),
        },
        async ({ operatorUserId }) => run(operatorUserId),
      );
    } else {
      report = await run(null);
    }
    if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) {
      throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    }
    if (invocation.apply) console.log(`Reason: ${sanitizeCliReason(invocation.reason as string)}`);
    print(report, argv.includes('--verbose'));
    return report.conflicts.length > 0 || report.skipped.length > 0 || report.missingGuardTripped ? 3 : 0;
  } catch (error) {
    if (error instanceof AssetError) {
      console.error(error.code);
      return 1;
    }
    throw error;
  } finally {
    try {
      await prisma.$disconnect();
    } finally {
      await closeRedisClient(redis);
    }
  }
}

void main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(safeCliErrorMessage(error));
    process.exit(1);
  },
);
