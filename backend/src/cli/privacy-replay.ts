import 'dotenv/config';
import { PrismaClient } from '../generated/prisma/client';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget } from './safety/cli-target';
import type { PrismaService } from '../common/prisma/prisma.service';
import { PrincipalContextInvalidator } from '../common/principal-context/principal-context-invalidator.service';
import { createRedisClient } from '../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../common/redis/load-redis-configuration';
import { AnonymizationService } from '../modules/privacy/anonymization/anonymization.service';
import { ErasureLedger, type ErasureLedgerEntry } from '../modules/privacy/anonymization/erasure-ledger';
import { readTombstoneKey } from '../modules/privacy/anonymization/tombstones';
import { DiskTicketAttachmentStorage } from '../modules/tickets/attachments/disk-ticket-attachment-storage';
import { resolveUploadRoot } from '../modules/tickets/attachments/resolve-upload-root';

/*
  Paket 2.6 (§12): re-applies anonymizations after a database restore.

  The ledger (uploads volume, privacy-ledger/erasures.jsonl) survives a DB
  restore; every entry whose user is not anonymized in the restored database
  is executed again with the same pseudonym.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh privacy-replay  # dry run (default)
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh privacy-replay \\
      --apply --reason "restore replay" --operator admin@example.invalid \\
      --confirm "privacy-replay@staging:<fingerprint>"
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh privacy-replay --export-ledger \\
      --apply --reason "restore ledger" --operator admin@example.invalid \\
      --confirm "privacy-replay@staging:<fingerprint>"
        # appends COMPLETED erasures from the DB that are missing in the ledger

  Exit code 0 = nothing left to do (or everything applied), 2 = some entries
  failed or were blocked (see the output).
*/

export type ReplayDecision = 'replay' | 'already_anonymized' | 'user_missing';

export function decideReplay(user: { anonymizedAt: Date | null } | null): ReplayDecision {
  if (user === null) return 'user_missing';
  return user.anonymizedAt === null ? 'replay' : 'already_anonymized';
}

export async function runPrivacyReplay(
  prisma: PrismaClient,
  ledger: ErasureLedger,
  options: {
    readonly apply: boolean;
    readonly exportLedger: boolean;
    readonly batchSize?: number;
    /**
     * W3.53 (`BA-privacy-10`): replaying a restored database from a ledger whose
     * chain does not verify would apply whatever an attacker left in the file. The
     * operator can insist, but the default is to refuse.
     */
    readonly allowBrokenLedger?: boolean;
    readonly principalContextInvalidator?: Pick<
      PrincipalContextInvalidator,
      'notifyUserChanged'
    >;
  },
  log: (line: string) => void = console.log,
): Promise<number> {
  const { apply, exportLedger, allowBrokenLedger = false } = options;
  const batchSize = options.batchSize ?? 1_000;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
    throw new Error('PRIVACY_REPLAY_PAGE_SIZE_INVALID');
  }
  {
    const verification = await ledger.verify();
    const { entries } = verification;
    log(`ledger=${ledger.location} entries=${entries.length} invalid_lines=${verification.invalidLines}`);
    log(
      `ledger_integrity=${verification.authenticated ? 'mac-sha256' : 'unauthenticated'} legacy=${verification.legacy} ` +
        `head=${verification.head === null ? 'none' : `${verification.head.seq}:${verification.head.mac.slice(0, 12)}`} ` +
        `broken=${verification.broken === null ? 'no' : `${verification.broken.seq ?? '?'}:${verification.broken.reason}`}`,
    );
    if (!verification.authenticated) {
      log('ledger_warning=no MAC key configured (PRIVACY_LEDGER_KEY / MFA_ENCRYPTION_KEY): entries cannot be verified');
    }
    if (verification.broken !== null && !allowBrokenLedger) {
      log(
        `ledger_refused seq=${verification.broken.seq ?? '?'} reason=${verification.broken.reason} ` +
          'pass --allow-broken-ledger to replay anyway',
      );
      return 3;
    }

    if (exportLedger) {
      const known = new Set(entries.map((entry) => entry.erasureId));
      let afterId: string | undefined;
      let missingCount = 0;
      let added = 0;
      for (;;) {
        const rows = await prisma.privacyErasure.findMany({
          where: { status: 'COMPLETED', ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
          orderBy: { id: 'asc' },
          take: batchSize,
          select: {
            id: true,
            userId: true,
            pseudonym: true,
            tombstones: true,
            deleteOwnAttachments: true,
            requestedByUserId: true,
            completedAt: true,
          },
        });
        if (rows.length === 0) break;
        for (const row of rows) {
          if (known.has(row.id)) continue;
          missingCount += 1;
          if (!apply) continue;
          const result = await ledger.append({
            v: 1,
            erasureId: row.id,
            userId: row.userId,
            pseudonym: row.pseudonym,
            tombstones: row.tombstones,
            deleteOwnAttachments: row.deleteOwnAttachments,
            requestedByUserId: row.requestedByUserId,
            completedAt: (row.completedAt ?? new Date()).toISOString(),
          });
          if (result.appended) added += 1;
          known.add(row.id);
        }
        afterId = rows[rows.length - 1]!.id;
        if (rows.length < batchSize) break;
      }
      if (!apply) {
        log(`export_ledger dry_run_add=${missingCount}; no entries appended (add --apply after operator approval)`);
        return 0;
      }
      log(`export_ledger added=${added}`);
      return 0;
    }

    // The last entry per user wins (a user is anonymized at most once).
    const byUser = new Map<string, ErasureLedgerEntry>();
    for (const entry of entries) byUser.set(entry.userId, entry);
    const candidates = [...byUser.values()];
    const todo: ErasureLedgerEntry[] = [];
    for (let offset = 0; offset < candidates.length; offset += batchSize) {
      const page = candidates.slice(offset, offset + batchSize);
      const users = await prisma.user.findMany({
        where: { id: { in: page.map((entry) => entry.userId) } },
        select: { id: true, anonymizedAt: true },
      });
      const byId = new Map(users.map((user) => [user.id, user] as const));
      for (const entry of page) {
        const decision = decideReplay(byId.get(entry.userId) ?? null);
        log(`${decision} erasure=${entry.erasureId} user=${entry.userId}`);
        if (decision === 'replay') todo.push(entry);
      }
    }
    log(`to_replay=${todo.length}${apply ? '' : ' (dry run; add --apply to execute)'}`);
    if (!apply || todo.length === 0) return 0;
    if (readTombstoneKey() === null) {
      log('PRIVACY_TOMBSTONE_KEY (or MFA_ENCRYPTION_KEY) is required');
      return 1;
    }

    // No ledger here: replayed entries are already in the file.
    const service = new AnonymizationService(
      prisma as unknown as PrismaService,
      { load: async () => ({}) } as never,
      new DiskTicketAttachmentStorage(resolveUploadRoot()),
      undefined,
      options.principalContextInvalidator,
    );
    let failed = 0;
    for (const entry of todo) {
      await prisma.privacyErasure.upsert({
        where: { id: entry.erasureId },
        create: {
          id: entry.erasureId,
          userId: entry.userId,
          pseudonym: entry.pseudonym,
          status: 'QUEUED',
          deleteOwnAttachments: entry.deleteOwnAttachments,
          requestedByUserId: entry.requestedByUserId,
        },
        update: { status: 'QUEUED', startedAt: null, error: null },
      });
      const result = await service.execute(entry.erasureId);
      log(`applied erasure=${entry.erasureId} status=${result?.status ?? 'SKIPPED'}${result?.error ? ` error=${result.error}` : ''}`);
      if (result?.status !== 'COMPLETED') failed += 1;
    }
    return failed === 0 ? 0 : 2;
  }
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const invocation = resolveCliInvocation({
    command: 'privacy-replay',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['export-ledger', 'allow-broken-ledger'],
    supportsApply: true,
    supportsRemove: false,
  });
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  if (invocation.apply && (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null)) {
    throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
  }
  const command = 'privacy-replay';
  const budget = cliBudgetFor(command);
  const batchSize = assertCliPageSize(command, budget.maxRowsPerChunk, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  const apply = invocation.apply;
  const exportLedger = argv.includes('--export-ledger');
  let redis: ReturnType<typeof createRedisClient> | null = null;
  let principalContextInvalidator:
    | Pick<PrincipalContextInvalidator, 'notifyUserChanged'>
    | undefined;
  if (apply && !exportLedger) {
    try {
      redis = createRedisClient(loadRedisConfiguration(env));
      redis.on('error', (error: Error) => {
        console.warn(`privacy_replay_redis_error type=${error.name}`);
      });
      principalContextInvalidator = new PrincipalContextInvalidator(
        prisma as unknown as PrismaService,
        redis,
      );
    } catch {
      console.warn('privacy_replay_redis_unavailable; durable authzVersion and session checks remain active');
    }
  }
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  try {
    const run = () => runPrivacyReplay(prisma, new ErasureLedger(), {
      apply,
      exportLedger,
      batchSize,
      allowBrokenLedger: argv.includes('--allow-broken-ledger'),
      ...(principalContextInvalidator === undefined ? {} : { principalContextInvalidator }),
    });
    let code: number;
    if (apply) {
      code = await runCliCommandWithAudit<number>(
        prisma as unknown as CliAuditClient,
        {
          command,
          target: invocation.target,
          reason: invocation.reason,
          operatorEmail: invocation.operatorEmail,
          confirmation: invocation.confirmation,
          budget,
          databaseStats: stats,
          summarize: (result) => ({ outcome: result === 0 ? 'completed' : 'failed', counts: { exitCode: result } }),
        },
        run,
      );
    } else {
      code = await run();
      console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
    }
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return code;
  } finally {
    await prisma.$disconnect();
    redis?.disconnect();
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
