import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { auditLogActions, auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import { recordAuditEntry } from '../modules/audit-log/record-audit-entry';
import type { PrismaService } from '../common/prisma/prisma.service';
import {
  inventorySettingsSecrets,
  repairSettingsSecrets,
  type SettingsSecretInventoryState,
  type SettingsSecretInventoryStore,
} from '../modules/settings/settings-secret-inventory';

/*
  W3.94 (`BA-settings-12`): what the database actually holds for the settings the
  application treats as `secret`, and a repair that proves itself.

    node dist/src/cli/settings-secret-inventory.js
    node dist/src/cli/settings-secret-inventory.js --apply \
      --confirm-key-id <key id printed by the dry run> --reason "..."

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
    const flag = argv[index];
    if (flag === undefined || !flag.startsWith('--')) return null;
    // A flag repeated twice is a typo, not a stronger instruction.
    if (seen.has(flag)) return null;
    seen.add(flag);
    if (booleanFlags.has(flag)) {
      if (flag === '--apply') apply = true;
      else allowDevelopmentKey = true;
      continue;
    }
    if (!valueFlags.has(flag)) return null;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return null;
    index += 1;
    if (flag === '--confirm-key-id') confirmKeyId = value;
    else reason = value;
  }

  if (!apply) {
    // Read-only mode takes no repair arguments at all: silently ignoring one
    // would let an operator believe a repair ran.
    if (confirmKeyId !== null || reason !== null || allowDevelopmentKey) return null;
    return { apply: false, confirmKeyId: null, reason: null, allowDevelopmentKey: false };
  }
  if (confirmKeyId === null || reason === null || reason.trim().length < 5) {
    return null;
  }
  return { apply: true, confirmKeyId, reason, allowDevelopmentKey };
}

function prismaFromEnv(): PrismaClient | null {
  const connectionString = process.env.DATABASE_URL;
  return connectionString
    ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
    : null;
}

function store(prisma: PrismaClient): SettingsSecretInventoryStore {
  return {
    listSecretRows: (afterKey, take) =>
      prisma.appSetting.findMany({
        where: { isSecret: true, ...(afterKey === null ? {} : { key: { gt: afterKey } }) },
        select: { key: true, value: true, updatedAt: true },
        orderBy: { key: 'asc' },
        take,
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

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = parseSettingsSecretInventoryArgs(argv);
  if (command === null) {
    console.error(settingsSecretInventoryUsage);
    return 2;
  }
  const prisma = prismaFromEnv();
  if (prisma === null) {
    console.error('DATABASE_URL is required');
    return 2;
  }
  try {
    const inventory = await inventorySettingsSecrets({ store: store(prisma), env });
    console.log(
      `settings-secret-inventory: ${inventory.entries.length} secret row(s) · ` +
        `key_id=${inventory.keyId ?? 'none'} · key_source=${inventory.keySource} · ` +
        `apply=${command.apply ? 'yes' : 'no'}`,
    );
    for (const entry of [...inventory.entries].sort(
      (left, right) => stateOrder.indexOf(left.state) - stateOrder.indexOf(right.state),
    )) {
      console.log(
        `${entry.key.padEnd(46)} ${entry.state.padEnd(13)} ${entry.updatedAt.toISOString()}`,
      );
    }
    const counts = stateOrder
      .map((state) => `${state}=${inventory.counts[state]}`)
      .join(' ');
    console.log(`counts: ${counts}`);

    if (!inventory.hasCurrentKey) {
      console.error(
        'No settings encryption key in this environment: states were decided from the column only. ' +
          'Set SETTINGS_ENCRYPTION_KEY (the one the application boots with) to classify and repair.',
      );
      return 2;
    }
    if (command.apply) {
      if (
        inventory.keySource === 'development' &&
        !command.allowDevelopmentKey
      ) {
        console.error(
          'The current key is the non-production development fallback (no SETTINGS_ENCRYPTION_KEY, ' +
            'no MFA_ENCRYPTION_KEY): writing envelopes with it only works if the application also ' +
            'boots without a key. Nothing was written; pass --allow-development-key if that is the case.',
        );
        return 2;
      }
      if (command.confirmKeyId !== inventory.keyId) {
        console.error(
          `--confirm-key-id does not match the current key (${inventory.keyId ?? 'none'}); nothing was written`,
        );
        return 2;
      }
      const repair = await repairSettingsSecrets({ store: store(prisma), env });
      console.log(
        `repair: repaired=${repair.repaired.length} verified=${repair.verified} ` +
          `concurrent_skip=${repair.skippedConcurrentChange.length} failed=${repair.failed.length} ` +
          `untouched=${repair.untouched.length}`,
      );
      for (const key of repair.untouched) {
        console.log(`untouched key=${key.key} state=${key.state}`);
      }
      for (const key of repair.failed) console.log(`FAILED key=${key}`);
      /*
        W3.94a: audited on **every** `--apply`, exactly like `secrets.js
        reencrypt-settings` — a run that found nothing to rewrite is still an
        operator action on the key, and skipping the entry would leave a repair
        that crashed *after* writing its rows unaudited (which is what happened on
        2026-10-29: the entry was rejected and there was no second chance, because a
        re-run has nothing left to repair).
      */
      try {
        await recordAuditEntry(prisma as unknown as PrismaService, {
          action: auditLogActions.securitySettingsSecretsReencrypted,
          entityType: auditLogEntityTypes.securityKey,
          entityId: 'SETTINGS_ENCRYPTION_KEY',
          actorUserId: null,
          metadata: repairAuditMetadata({
            inventory,
            repair,
            reason: command.reason,
          }) as never,
        });
      } catch (error) {
        // The rows are already rewritten and verified; say exactly that, and fail,
        // because a secret rewrite nobody recorded is not an acceptable outcome.
        console.error(
          `The repair itself is verified (repaired=${repair.repaired.length} verified=${repair.verified}), ` +
            `but the audit entry was rejected: ${(error as Error).message}`,
        );
        console.error(
          'Rows are fine; the record is not. Fix the audit schema and re-run --apply (a no-op run records the entry).',
        );
        return 1;
      }
      const clean =
        repair.failed.length === 0 &&
        repair.skippedConcurrentChange.length === 0 &&
        repair.untouched.length === 0;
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
      console.log(
        `Re-run with: node dist/src/cli/settings-secret-inventory.js --apply ` +
          `--confirm-key-id ${inventory.keyId ?? '<key id>'} --reason "..."`,
      );
    }
    const blocking =
      inventory.counts.unreadable +
      inventory.counts.malformed +
      inventory.counts['non-string'];
    if (blocking > 0) {
      console.error(
        `${blocking} row(s) no configured key can open; a repair will not touch them — ` +
          'the key they were written with has to be configured as SETTINGS_ENCRYPTION_KEY_PREVIOUS.',
      );
    }
    // A plaintext row still works (W3.24 reads it as-is); it is a finding, not a
    // failure — which is why only the blocking states fail the command.
    return blocking > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(`settings-secret-inventory failed: ${(error as Error).message}`);
      process.exit(1);
    });
}
