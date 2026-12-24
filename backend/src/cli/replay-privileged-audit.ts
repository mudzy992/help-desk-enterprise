import 'dotenv/config';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { CliInvocationError, formatCliTarget, hasCliFlag, readCliFlag } from './safety/cli-target';
import { TransactionalOutboxService } from '../common/outbox/transactional-outbox.service';
import { privilegedAuditTopic } from '../common/privileged-audit/privileged-audit.outbox';
import type { PrismaService } from '../common/prisma/prisma.service';

const command = 'replay-privileged-audit';
const defaultLimit = 50;
const replayableErrors = [
  'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.sessions_revoked_all:count',
  'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_recovery_used:remaining',
  'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.session_revoked:reason',
  'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_passkey_enrolled:aaguid',
] as const;

type ReplayCandidate = Readonly<{ id: string; lastError: string | null }>;
type ReplayClient = CliAuditClient & {
  readonly outboxMessage: {
    count(args: Record<string, unknown>): Promise<number>;
    findMany(args: Record<string, unknown>): Promise<readonly ReplayCandidate[]>;
  };
};

function replayWhere() {
  return {
    topic: privilegedAuditTopic,
    status: 'DEAD_LETTER',
    lastError: { in: [...replayableErrors] },
  };
}

export async function previewPrivilegedAuditReplay(
  client: ReplayClient,
  limit = defaultLimit,
): Promise<{ readonly eligible: number; readonly selected: readonly ReplayCandidate[] }> {
  const where = replayWhere();
  const [eligible, selected] = await Promise.all([
    client.outboxMessage.count({ where }),
    client.outboxMessage.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, lastError: true },
    }),
  ]);
  return { eligible, selected };
}

function summarizeErrors(rows: readonly ReplayCandidate[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const error = replayableErrors.find((candidate) => candidate === row.lastError);
    if (error !== undefined) counts[error.slice('Error: '.length)] = (counts[error.slice('Error: '.length)] ?? 0) + 1;
  }
  return counts;
}

async function previewOrFail(client: ReplayClient, limit: number) {
  try {
    return await previewPrivilegedAuditReplay(client, limit);
  } catch (error) {
    throw new CliInvocationError(`CLI_REPLAY_PREVIEW_QUERY_FAILED:${safeCliErrorMessage(error)}`);
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (hasCliFlag(argv, 'help')) {
    console.log(
      'replay-privileged-audit [--limit <1..100>] [--apply --reason <text> --operator <admin> --allow-production --confirm <phrase>]\n' +
        'Without --apply, this is a read-only preview. Only the four reviewed metadata-schema dead-letter errors are eligible.',
    );
    return 0;
  }

  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['limit', 'json'],
    supportsApply: true,
    supportsRemove: false,
    productionPolicy: 'allow',
  });
  const budget = cliBudgetFor(command);
  const requestedLimit = readCliFlag(argv, 'limit');
  const limit = assertCliPageSize(command, requestedLimit === null ? defaultLimit : Number(requestedLimit), budget);
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  if (invocation.apply && (invocation.reason === null || invocation.reason.trim().length < 8)) {
    throw new Error('REPLAY_REASON_MINIMUM_LENGTH:8');
  }
  if (!invocation.apply) {
    console.log('Preview only: no outbox rows were changed.');
    console.log(`To select: at most ${limit} eligible dead-letter rows, oldest first.`);
    console.log(`To execute: --apply --reason "<at least 8 characters>" --operator <active-admin> --allow-production --confirm "${invocation.expectedConfirmation}"`);
  }

  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  let cliDatabase: ReturnType<typeof createCliPrismaClient>;
  try {
    cliDatabase = createCliPrismaClient({ connectionString, command, budget, env });
  } catch (error) {
    throw new CliInvocationError(`CLI_REPLAY_DB_CLIENT_INIT_FAILED:${safeCliErrorMessage(error)}`);
  }
  const { prisma, stats } = cliDatabase;
  const client = prisma as unknown as ReplayClient;
  const outbox = new TransactionalOutboxService(prisma as unknown as PrismaService);

  try {
    if (!invocation.apply) {
      const preview = await previewOrFail(client, limit);
      console.log(`Eligible matching rows: ${preview.eligible}; selected for next batch: ${preview.selected.length}.`);
      for (const [error, count] of Object.entries(summarizeErrors(preview.selected)).sort(([a], [b]) => a.localeCompare(b))) {
        console.log(`  ${error}: ${count}`);
      }
      return 0;
    }

    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const result = await runCliCommandWithAudit<{ readonly replayed: number; readonly eligibleBefore: number }>(
      client,
      {
        command,
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (value) => ({ outcome: 'completed', counts: { replayed: value.replayed, eligibleBefore: value.eligibleBefore } }),
        summarizeFailure: () => ({ outcome: 'failed', counts: { failed: 1 } }),
      },
      async () => {
        const preview = await previewOrFail(client, limit);
        let replayed = 0;
        for (const row of preview.selected) {
          await outbox.replayDeadLetter(row.id, {
            actor: invocation.operatorEmail!,
            reason: invocation.reason!,
          });
          replayed += 1;
        }
        return { replayed, eligibleBefore: preview.eligible };
      },
    );
    console.log(`Replayed ${result.replayed} of ${result.eligibleBefore} eligible rows in this batch.`);
    console.log('The application worker will drain them using its normal bounded retry loop.');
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
