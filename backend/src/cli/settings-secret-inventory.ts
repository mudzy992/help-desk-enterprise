import 'dotenv/config';
import type { PrismaClient } from '../generated/prisma/client';
import { auditLogActions, auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import { recordAuditEntry } from '../modules/audit-log/record-audit-entry';
import type { PrismaService } from '../common/prisma/prisma.service';
import {
  inventorySettingsSecrets,
  repairSettingsSecrets,
  type SettingsSecretRepairReport,
  type SettingsSecretInventoryState,
  type SettingsSecretInventoryStore,
} from '../modules/settings/settings-secret-inventory';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag } from './safety/cli-target';

/*
  W3.94 (`BA-settings-12`): what the database actually holds for the settings the
  application treats as `secret`, and a repair that proves itself.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh settings-secret-inventory
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh settings-secret-inventory --apply \
      --confirm-key-id <key id from the dry run> --reason "..." \
      --operator admin@example.invalid --confirm "settings-secret-inventory@staging:<fingerprint>"

  The dry run is read-only and safe against a production-equivalent database: it
  opens envelopes (in memory) to decide whether the current key can read them, and
  prints states and key names — never a value.

  `--apply` needs the key id printed by the dry run. That is the guard against the
  one way this operation can break a working installation: running it with a
  different `SETTINGS_ENCRYPTION_KEY` than the application boots with would
  re-wrap the operator's hand-entered secrets (the LDAPS bind password, for
  instance) under a key the application cannot open. Every rewritten row is read
  back and decrypted to the same plaintext before the command reports success.

  Exit codes: 0 nothing to do · 1 action needed or a verification failed ·
  2 usage or configuration error.
*/

export type SettingsSecretInventoryCommand = {
  readonly apply: boolean;
  readonly confirmKeyId: string | null;
  readonly reason: string | null;
  readonly allowDevelopmentKey: boolean;
};

export const settingsSecretInventoryUsage =
  'Usage: settings-secret-inventory [--apply --confirm-key-id <id> --reason "<reason>" ' +
  '[--allow-development-key]]';

export function parseSettingsSecretInventoryArgs(
  argv: readonly string[],
): SettingsSecretInventoryCommand | null {
  const booleanFlags = new Set(['--apply', '--allow-development-key']);
  const valueFlags = new Set(['--confirm-key-id', '--reason']);
  const seen = new Set<string>();
  let apply = false;
  let allowDevelopmentKey = false;
  let confirmKeyId: string | null = null;
  let reason: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined || !argument.startsWith('--')) return null;
    const separator = argument.indexOf('=');
    const flag = argument.slice(0, separator < 0 ? undefined : separator);
    const inlineValue = separator < 0 ? undefined : argument.slice(separator + 1);
    if (seen.has(flag)) return null;
    seen.add(flag);
    if (booleanFlags.has(flag)) {
      if (inlineValue !== undefined) return null;
      if (flag === '--apply') apply = true;
      else allowDevelopmentKey = true;
      continue;
    }
    if (!valueFlags.has(flag)) return null;
    const next = inlineValue ?? argv[index + 1];
    if (next === undefined || (inlineValue === undefined && next.startsWith('--'))) return null;
    if (inlineValue === undefined) index += 1;
    if (flag === '--confirm-key-id') confirmKeyId = next;
    else reason = next;
  }

  if (!apply) {
    if (confirmKeyId !== null || reason !== null || allowDevelopmentKey) return null;
    return { apply: false, confirmKeyId: null, reason: null, allowDevelopmentKey: false };
  }
  if (confirmKeyId === null || reason === null || reason.trim().length < 5) return null;
  return { apply: true, confirmKeyId, reason, allowDevelopmentKey };
}


function store(prisma: PrismaClient, budget: ReturnType<typeof cliBudgetFor>): SettingsSecretInventoryStore {
  return {
    listSecretRows: (afterKey, take) =>
      prisma.appSetting.findMany({
        where: { isSecret: true, ...(afterKey === null ? {} : { key: { gt: afterKey } }) },
        select: { key: true, value: true, updatedAt: true },
        orderBy: { key: 'asc' },
        take: assertCliPageSize('settings-secret-inventory', take, budget),
      }),
    readSecretRow: (key) =>
      prisma.appSetting.findUnique({
        where: { key },
        select: { key: true, value: true, updatedAt: true },
      }),
    compareAndSet: async (key, expectedUpdatedAt, nextValue) => {
      const result = await prisma.appSetting.updateMany({
        where: { key, updatedAt: expectedUpdatedAt },
        data: { value: nextValue },
      });
      return result.count === 1;
    },
  };
}

const stateOrder: readonly SettingsSecretInventoryState[] = [
  'unreadable',
  'malformed',
  'non-string',
  'previous-key',
  'plaintext',
  'ok',
  'empty',
];

/**
 * The audit metadata of one repair. Exported so the spec can assert it against the
 * real audit policy instead of trusting that the two lists stay in step — the
 * `AUDIT_METADATA_FIELD_NOT_ALLOWED` failure of 2026-10-29 was exactly that drift.
 */
export function repairAuditMetadata(input: {
  readonly inventory: { readonly keyId: string | null; readonly keySource: string };
  readonly repair: {
    readonly repaired: readonly string[];
    readonly verified: number;
    readonly skippedConcurrentChange: readonly string[];
    readonly failed: readonly string[];
    readonly untouched: readonly unknown[];
  };
  readonly reason: string | null;
}): Record<string, unknown> {
  return {
    reason: input.reason,
    via: 'server',
    keyId: input.inventory.keyId,
    keySource: input.inventory.keySource,
    reencrypted: input.repair.repaired.length,
    verified: input.repair.verified,
    untouched: input.repair.untouched.length,
    concurrentSkip: input.repair.skippedConcurrentChange.length,
    failed: input.repair.failed.length,
  };
}

function settingsInventoryLocalArgs(argv: readonly string[], apply: boolean): string[] {
  const commonValueFlags = new Set(['environment', 'operator', 'confirm']);
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith('--')) { result.push(argument); continue; }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (name === 'allow-production') continue;
    if (commonValueFlags.has(name) || (name === 'reason' && !apply)) {
      if (separator < 0 && argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('--')) index += 1;
      continue;
    }
    result.push(argument);
  }
  return result;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const localApply = hasCliFlag(argv, 'apply');
  const command = parseSettingsSecretInventoryArgs(settingsInventoryLocalArgs(argv, localApply));
  if (command === null) {
    console.error(settingsSecretInventoryUsage);
    return 2;
  }
  if (hasCliFlag(argv, 'allow-development-key') !== command.allowDevelopmentKey) {
    throw new Error('CLI_BOOLEAN_FLAG_HAS_VALUE');
  }
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is required');
    return 2;
  }
  const invocation = resolveCliInvocation({
    command: 'settings-secret-inventory',
    argv,
    env,
    databaseUrl: connectionString,
    additionalFlags: ['confirm-key-id', 'allow-development-key'],
    supportsApply: true,
    supportsRemove: false,
  });
  if (invocation.apply !== command.apply) throw new Error('CLI_APPLY_FLAG_REQUIRED');
  const budget = cliBudgetFor('settings-secret-inventory');
  const batchSize = assertCliPageSize('settings-secret-inventory', 200, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command: 'settings-secret-inventory', budget, env });
  const auditClient = prisma as unknown as CliAuditClient;
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    const inventory = await inventorySettingsSecrets({ store: store(prisma, budget), env, batchSize });
    console.log(
      `settings-secret-inventory: ${inventory.entries.length} secret row(s) · ` +
        `key_id=${inventory.keyId ?? 'none'} · key_source=${inventory.keySource} · ` +
        `apply=${command.apply ? 'yes' : 'no'}`,
    );
    for (const entry of [...inventory.entries].sort(
      (left, right) => stateOrder.indexOf(left.state) - stateOrder.indexOf(right.state),
    )) {
      console.log(`${entry.key.padEnd(46)} ${entry.state.padEnd(13)} ${entry.updatedAt.toISOString()}`);
    }
    const counts = stateOrder.map((state) => `${state}=${inventory.counts[state]}`).join(' ');
    console.log(`counts: ${counts}`);

    if (!inventory.hasCurrentKey) {
      console.error('No settings encryption key in this environment: states were decided from the column only. Set SETTINGS_ENCRYPTION_KEY (the one the application boots with) to classify and repair.');
      return 2;
    }
    if (command.apply) {
      if (inventory.keySource === 'development' && !command.allowDevelopmentKey) {
        console.error('The current key is the non-production development fallback; nothing was written. Pass --allow-development-key only when the application also boots without a key.');
        return 2;
      }
      if (command.confirmKeyId !== inventory.keyId) {
        console.error(`--confirm-key-id does not match the current key (${inventory.keyId ?? 'none'}); nothing was written`);
        return 2;
      }
      if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
        throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
      }
      const repair = await runCliCommandWithAudit<SettingsSecretRepairReport>(
        auditClient,
        {
          command: 'settings-secret-inventory',
          target: invocation.target,
          reason: invocation.reason,
          operatorEmail: invocation.operatorEmail,
          confirmation: invocation.confirmation,
          budget,
          databaseStats: stats,
          summarize: (result) => ({
            outcome: result.failed.length === 0 && result.skippedConcurrentChange.length === 0 && result.untouched.length === 0 ? 'completed' : 'failed',
            counts: { repaired: result.repaired.length, verified: result.verified, concurrentSkip: result.skippedConcurrentChange.length, failed: result.failed.length, untouched: result.untouched.length },
          }),
          summarizeFailure: () => ({ outcome: 'failed', counts: { failed: 1 } }),
        },
        async ({ operatorUserId, operationId }) => {
          const result = await repairSettingsSecrets({ store: store(prisma, budget), env, batchSize });
          try {
            await recordAuditEntry(prisma as unknown as PrismaService, {
              action: auditLogActions.securitySettingsSecretsReencrypted,
              entityType: auditLogEntityTypes.securityKey,
              entityId: 'SETTINGS_ENCRYPTION_KEY',
              actorUserId: operatorUserId,
              requestId: operationId,
              metadata: repairAuditMetadata({ inventory, repair: result, reason: sanitizeCliReason(command.reason ?? '') }) as never,
            });
          } catch {
            throw new Error('CLI_DOMAIN_AUDIT_WRITE_FAILED');
          }
          return result;
        },
      );
      console.log(
        `repair: repaired=${repair.repaired.length} verified=${repair.verified} ` +
          `concurrent_skip=${repair.skippedConcurrentChange.length} failed=${repair.failed.length} ` +
          `untouched=${repair.untouched.length}`,
      );
      for (const key of repair.untouched) console.log(`untouched key=${key.key} state=${key.state}`);
      for (const key of repair.failed) console.log(`FAILED key=${key}`);
      const clean = repair.failed.length === 0 && repair.skippedConcurrentChange.length === 0 && repair.untouched.length === 0;
      if (!clean) {
        console.error('Repair finished with rows still needing attention; re-run the dry run.');
        return 1;
      }
      console.log('Repair verified: every secret row holds an envelope the current key opens.');
      return 0;
    }

    console.log(
      inventory.settled
        ? 'Every secret row is readable by the application as it is (plaintext rows included).'
        : 'Action needed: see the states above.',
    );
    const pending = inventory.counts.plaintext + inventory.counts['previous-key'];
    if (pending > 0) {
      console.log(`Re-run with: --apply --confirm-key-id ${inventory.keyId ?? '<key id>'} --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
    }
    const blocking = inventory.counts.unreadable + inventory.counts.malformed + inventory.counts['non-string'];
    if (blocking > 0) {
      console.error(`${blocking} row(s) no configured key can open; a repair will not touch them — set the previous key as SETTINGS_ENCRYPTION_KEY_PREVIOUS.`);
    }
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return blocking > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(`settings-secret-inventory failed: ${safeCliErrorMessage(error)}`);
      process.exit(1);
    });
}
