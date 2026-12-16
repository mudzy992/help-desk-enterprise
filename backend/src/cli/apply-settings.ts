import 'dotenv/config';
import type { PrismaService } from '../common/prisma/prisma.service';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget } from './safety/cli-target';
import { applicationSettings } from '../modules/settings/definitions/application-settings';
import { persistSettingValues } from '../modules/settings/persist-setting-value';
import { createSettingsRegistry } from '../modules/settings/registry/create-settings-registry';
import { isReservedSettingValue } from '../modules/settings/settings.redaction';
import { validateSettingValue } from '../modules/settings/settings-value';
import { isWorkflowOwned } from '../modules/settings/settings-write-policy';
import { newSettingsCorrelationId } from '../modules/settings/settings-mutation-correlation';
import type { SettingDefinition, SettingValue } from '../modules/settings/settings.types';

/*
  Bulk setting writer for operators: applies a JSON object `{ "<key>": value }`
  read from stdin through the same validation, persistence and change log as
  `PUT /settings`. All values are validated before anything is written; the
  default is a read-only plan; the accepted pack is committed in one transaction,
  including its change-log entries, under the common target/operator approval contract.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh apply-settings < settings.json

    # After reviewing the plan and target, apply with the exact confirmation:
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh apply-settings \
      --apply --reason "Paket 1.8 test AD" --operator admin@example.invalid \
      --confirm "apply-settings@staging:<fingerprint>" < settings.json

  Running processes pick the values up within the settings snapshot TTL.
*/

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function planSettings(
  input: unknown,
  resolve: (key: string) => SettingDefinition,
): Array<{ definition: SettingDefinition; value: SettingValue }> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Input must be a JSON object { "<setting key>": value }');
  }
  const errors: string[] = [];
  const plan: Array<{ definition: SettingDefinition; value: SettingValue }> = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    try {
      const definition = resolve(key);
      // W3.55 (`BA-settings-04`): install bookkeeping is not configuration. It is
      // refused here — with every other invalid key, before a single row is
      // written — instead of failing halfway through the pack.
      if (isWorkflowOwned(definition)) {
        throw new Error('written by the install workflow, not by a settings pack');
      }
      // W3.56 (`BA-settings-06`): a config pack exported from a redacted read
      // carries `[REDACTED]` for secrets. Importing it would store the marker as
      // the credential, so the pack is refused here, before any write.
      if (isReservedSettingValue(value)) {
        throw new Error(
          'is the redaction placeholder, not a value; omit the key to keep the stored one',
        );
      }
      plan.push({ definition, value: validateSettingValue(definition, value as SettingValue) });
    } catch (error) {
      errors.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Invalid settings, nothing written:\n  ${errors.join('\n  ')}`);
  }
  return plan;
}

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const invocation = resolveCliInvocation({
    command: 'apply-settings',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['dry-run'],
    supportsRemove: false,
  });
  const explicitDryRun = argv.includes('--dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const dryRun = !invocation.apply;
  const registry = createSettingsRegistry(applicationSettings);
  const plan = planSettings(JSON.parse(await readStdin()), (key) => registry.requireDefinition(key));
  const budget = cliBudgetFor('apply-settings');
  assertCliPageSize('apply-settings', Math.max(1, plan.length), budget);
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  for (const { definition } of plan) {
    console.log(`${dryRun ? '[dry-run] ' : ''}${definition.key}${definition.visibility === 'secret' ? ' (secret)' : ''}`);
  }
  if (dryRun) {
    console.log(`${plan.length} setting(s) valid; nothing written.`);
    if (invocation.reason === null) console.error(`to write: re-run with --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
    return 0;
  }

  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const { prisma, stats } = createCliPrismaClient({
    connectionString,
    command: 'apply-settings',
    budget,
    env,
  });
  if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
    throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
  }
  const requestId = newSettingsCorrelationId('cli');
  console.log(`request id: ${requestId}`);
  const updatedKeys: string[] = [];
  try {
    await runCliCommandWithAudit<Awaited<ReturnType<typeof persistSettingValues>>>(
      prisma as unknown as CliAuditClient,
      {
        command: 'apply-settings',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        operationId: requestId,
        budget,
        databaseStats: stats,
        summarize: () => ({ outcome: 'completed', counts: { settings: updatedKeys.length } }),
        summarizeFailure: () => ({ outcome: 'failed', counts: { settingsWritten: updatedKeys.length, settingsNotWritten: plan.length - updatedKeys.length } }),
      },
      async ({ operatorUserId, operationId }) => {
        const result = await persistSettingValues(
          prisma as unknown as PrismaService,
          registry,
          plan,
          {
            reason: sanitizeCliReason(invocation.reason as string),
            actorUserId: operatorUserId,
            requestId: operationId,
          },
          { requestId: operationId },
        );
        updatedKeys.push(...result.updatedKeys);
        return result;
      },
    );
    console.log(`${updatedKeys.length} setting(s) written.`);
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
