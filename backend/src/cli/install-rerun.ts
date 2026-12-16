import 'dotenv/config';
import type { PrismaService } from '../common/prisma/prisma.service';
import { applicationSettings } from '../modules/settings/definitions/application-settings';
import { createSettingsRegistry } from '../modules/settings/registry/create-settings-registry';
import { persistSettingValues } from '../modules/settings/persist-setting-value';
import { newSettingsCorrelationId } from '../modules/settings/settings-mutation-correlation';
import { installRerunEnvironmentKey } from '../modules/install/install-rerun.constants';
import { readInstallRerunAllowed } from '../modules/install/read-install-rerun-allowed';
import {
  planInstallRerunClears,
  resolveInstallRerunKeys,
} from '../modules/install/plan-install-rerun';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag, readCliFlag } from './safety/cli-target';

/*
  Ops-only reopening of a finished installation (owner decision 6), the script
  form of `POST /install/restart`. It clears exactly the keys the route clears
  (one shared plan) through the same validation and change log:

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh install-rerun [--include-step-markers]

    # After reviewing the keys and target, apply with the exact confirmation:
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh install-rerun \
      --apply --reason "Ponovno pokretanje instalacije" --operator admin@example.invalid \
      --confirm "install-rerun@staging:<fingerprint>" [--include-step-markers]

  `INSTALL_ALLOW_RERUN=true` is required, exactly as for the route. Preview is
  read-only by default; writes require the shared target/operator approval.
*/

const usage =
  'Usage: install-rerun --environment <env> [--include-step-markers] [--apply --reason "<why>" --operator <admin> --confirm <phrase>]';

export type InstallRerunCliInput = {
  readonly reason: string | null;
  readonly includeStepMarkers: boolean;
  readonly dryRun: boolean;
};

/** Arguments and switches in one place, so the rules above are testable. */
export function readInstallRerunCliInput(
  argv: readonly string[],
  environment: NodeJS.Dict<string>,
): InstallRerunCliInput {
  if (!readInstallRerunAllowed(environment)) {
    throw new Error(
      `${installRerunEnvironmentKey}=true is required to reopen a finished installation (ops only)`,
    );
  }
  const reason = readCliFlag(argv, 'reason');
  if (reason !== null && (reason.length === 0 || reason.trim().length < 3)) {
    throw new Error(usage);
  }
  return {
    reason: reason?.trim() ?? null,
    includeStepMarkers: hasCliFlag(argv, 'include-step-markers'),
    dryRun: hasCliFlag(argv, 'dry-run'),
  };
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let parsed: InstallRerunCliInput;
  try {
    parsed = readInstallRerunCliInput(argv, env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const invocation = resolveCliInvocation({
    command: 'install-rerun',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['include-step-markers', 'dry-run'],
    supportsApply: true,
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const input: InstallRerunCliInput = { ...parsed, dryRun: !invocation.apply };
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor('install-rerun');
  const { prisma: client, stats } = createCliPrismaClient({ connectionString, command: 'install-rerun', budget, env });
  const prisma = client as unknown as PrismaService;
  const registry = createSettingsRegistry(applicationSettings);
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  try {
    const keys = resolveInstallRerunKeys({ includeStepMarkers: input.includeStepMarkers });
    const rows = await client.appSetting.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, value: true },
    });
    const currentByKey = new Map<string, unknown>(rows.map((row) => [row.key, row.value] as const));
    const clears = planInstallRerunClears({
      registry,
      currentByKey,
      includeStepMarkers: input.includeStepMarkers,
    });
    if (clears.length === 0) {
      console.log('Nothing to clear: the wizard is already open.');
      return 0;
    }
    assertCliPageSize('install-rerun', Math.max(1, clears.length), budget);
    for (const clear of clears) {
      console.log(`${input.dryRun ? '[dry-run] ' : ''}${clear.definition.key} -> ${JSON.stringify(clear.value)}`);
    }
    if (input.dryRun) {
      console.log(`${clears.length} key(s) would be cleared; nothing written.`);
      console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
      return 0;
    }
    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const requestId = newSettingsCorrelationId('install');
    const result = await runCliCommandWithAudit<Awaited<ReturnType<typeof persistSettingValues>>>(
      client as unknown as CliAuditClient,
      {
        command: 'install-rerun',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        operationId: requestId,
        budget,
        databaseStats: stats,
        summarize: (value) => ({ outcome: 'completed', counts: { cleared: value.updatedKeys.length } }),
      },
      ({ operatorUserId, operationId }) => persistSettingValues(
        prisma,
        registry,
        clears,
        { reason: sanitizeCliReason(invocation.reason as string), actorUserId: operatorUserId, requestId: operationId },
        { source: 'install', requestId: operationId },
      ),
    );
    console.log(`request id: ${requestId}`);
    console.log(`${result.updatedKeys.length} key(s) cleared; the wizard is open again.`);
    console.log('Open /install and unlock it with INSTALL_TOKEN; the rest of the product answers SETUP_REQUIRED until then.');
    if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return 0;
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
